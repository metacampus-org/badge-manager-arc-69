/**
 * Badge requests and approval for the Badge Manager (web and iOS).
 *
 * Requests are off-chain rows in the app database (lib/badge-requests.ts). The campus records a
 * request for a student after it has verified the student's identity and that the requesting
 * Algorand wallet is theirs (walletVerifiedAt / verifiedBy). No badge app is read or called.
 *
 * Approving a verified request checks the chain read-only (the student has opted in to mC Token,
 * the Treasury holds at least 1 unit) and stores the unsigned seal group:
 * [0] axfer of 1 mC Token Treasury -> student with the seal note, [1] afrz of the student's
 * holding. A frozen holding switches [0] to the clawback-authority transfer (see
 * docs/second-badge-transfer.md). Recording the signed group's transaction id marks the
 * metaBADGE sealed. Nothing is signed or sent here. TestNet only (see issuance-network.ts).
 * Deps are injected so the logic can be tested without a network.
 */
import { randomBytes } from 'node:crypto'
import { AcademicError, parseId } from './academic-structure'
import {
  type BadgeIssuanceRecord,
  type BadgeIssuanceRepo,
  type CourseObject,
  MC_TOKEN_ASA_ID,
  alreadyApprovedError,
  badgeRequestId,
  buildArc69Note,
  validateSessionAsa,
  validateRequestHash,
  validateSlo,
  validateTerm,
} from './badge-issuance'
import type { BadgeRequestRecord, BadgeRequestRepo } from './badge-requests'
import { assertNotMainnet, confirmNotMainnetParams, type GenesisParams } from './issuance-network'
import { validateAlgorandAddress } from './student-records'
import type { CatalogStore } from './storage/types'
import { TREASURY_NOT_CONFIGURED_MESSAGE } from './treasury-messages'
import type { StudentRecord, StudentStore } from './storage/student-types'

/** One mC Token holding as algod reports it. A missing holding means the account has not opted in. */
export interface McTokenHolding {
  optedIn: boolean
  amount: number | bigint
  frozen: boolean
}

/** Read-only view of mC Token on chain for one approval (injected; mocked in tests). */
export interface McTokenHoldings {
  /** Asset roles. The Treasury must be the freeze and clawback account. */
  freeze: string | null
  clawback: string | null
  /** Asset decimals; must be 0 so that 1 base unit is 1 mC Token. null when the node did not report it. */
  decimals: number | null
  student: McTokenHolding
  treasury: McTokenHolding
}

export interface BadgeRequestDeps {
  catalog: CatalogStore
  students: StudentStore
  issuances: BadgeIssuanceRepo
  requests: BadgeRequestRepo
  /** Campus Treasury (issuer) address: campus row first, then the env fallbacks (lib/treasury.ts). */
  issuerForCampus: (campus: { id: number; code: string; treasuryAddress?: string | null }) => string | null
  network: string
  /** algod params (genesis id/hash). Checked before an approval is persisted; MainNet → 409, unreachable → 503. */
  fetchParams: () => Promise<GenesisParams>
  /**
   * Read-only mC Token check before the seal group is built. A plain Error (node unreachable)
   * is a 503 and nothing is stored; an AcademicError passes through.
   */
  readHoldings: (q: { assetId: number; issuer: string; student: string }) => Promise<McTokenHoldings>
  /** Defaults to MC_TOKEN_ASA_ID (773957514, TestNet). */
  mcTokenAsaId?: number
}

/**
 * 409 when the campus Treasury is not the mC Token freeze and clawback account: it can sign in and
 * manage its campuses, but cannot seal metaBADGES.
 */
export function treasuryRolesMessage(assetId: number = MC_TOKEN_ASA_ID): string {
  return `This Treasury isn't the mC Token (ASA ${assetId}) freeze and clawback account, so it can sign in and manage campuses but can't seal metaBADGES. Set this campus's Treasury to the account that holds those roles.`
}

export function notOptedInMessage(assetId: number = MC_TOKEN_ASA_ID): string {
  return `The student wallet has not opted in to mC Token (ASA ${assetId}). Ask the student to opt in, then approve again.`
}

export function treasuryEmptyMessage(assetId: number = MC_TOKEN_ASA_ID): string {
  return `The Treasury holds no mC Token (ASA ${assetId}) to send. Fund the Treasury, then approve again.`
}

export function decimalsMessage(assetId: number = MC_TOKEN_ASA_ID): string {
  return `mC Token (ASA ${assetId}) must have 0 decimals so that 1 unit is 1 metaBADGE. Nothing was saved; check the network configuration.`
}

export const HOLDINGS_UNAVAILABLE_MESSAGE =
  'Algorand node unavailable: could not read the mC Token holdings. Nothing was saved; try again.'

export const WALLET_NOT_VERIFIED_MESSAGE =
  "The campus has not verified this student's identity and wallet yet. Verify the request, then approve."

export interface BadgeRequestView {
  id: number
  requestHash: string
  walletAddress: string
  requestedAt: string
  requestedBy: string | null
  walletVerifiedAt: string | null
  verifiedBy: string | null
  hashVerified: boolean
  /** The linked student; `walletMatches` is false when the student's linked wallet changed since the request. */
  student: (Pick<StudentRecord, 'id' | 'studentId' | 'studentHash'> & { archived: boolean; walletMatches: boolean }) | null
  issuance: Pick<BadgeIssuanceRecord, 'id' | 'status' | 'asaId' | 'courseId' | 'sessionAsa' | 'term' | 'approvedAt'> | null
}

function issuanceView(i: BadgeIssuanceRecord | null): BadgeRequestView['issuance'] {
  return i ? { id: i.id, status: i.status, asaId: i.asaId, courseId: i.courseId, sessionAsa: i.sessionAsa, term: i.term, approvedAt: i.approvedAt } : null
}

async function studentFor(deps: BadgeRequestDeps, r: BadgeRequestRecord): Promise<BadgeRequestView['student']> {
  try {
    const s = await deps.students.getStudent(r.studentRowId)
    return {
      id: s.id,
      studentId: s.studentId,
      studentHash: s.studentHash,
      archived: !!s.archivedAt,
      walletMatches: !!s.walletAddress && s.walletAddress === r.walletAddress,
    }
  } catch (e) {
    if (e instanceof AcademicError && e.status === 404) return null
    throw e
  }
}

/** GET /api/badge-requests?campusId= — off-chain requests with the student and any active issuance. Reads no chain. */
export async function listBadgeRequests(deps: BadgeRequestDeps, campusId: number) {
  await deps.catalog.getCampus(campusId)
  const issued = await deps.issuances.list(campusId)
  const byHash = new Map<string, BadgeIssuanceRecord>()
  for (const i of issued) {
    const cur = byHash.get(i.requestHash)
    if (!cur || (cur.status === 'released' && i.status !== 'released')) byHash.set(i.requestHash, i)
  }
  const requests: BadgeRequestView[] = []
  for (const r of await deps.requests.list(campusId)) {
    requests.push({
      id: r.id,
      requestHash: r.requestHash,
      walletAddress: r.walletAddress,
      requestedAt: r.requestedAt,
      requestedBy: r.requestedBy,
      walletVerifiedAt: r.walletVerifiedAt,
      verifiedBy: r.verifiedBy,
      hashVerified: r.hashVerified,
      student: await studentFor(deps, r),
      issuance: issuanceView(byHash.get(r.requestHash) ?? null),
    })
  }
  return { campusId, mcTokenAsaId: deps.mcTokenAsaId ?? MC_TOKEN_ASA_ID, requests, issuances: issued }
}

function requireObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AcademicError(400, 'Request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function rejectUnknown(o: Record<string, unknown>, allowed: string[]) {
  const set = new Set(allowed)
  const unknown = Object.keys(o).filter((k) => !set.has(k))
  if (unknown.length) throw new AcademicError(400, `Unknown field(s): ${unknown.join(', ')}`)
}

function parseCourseObject(raw: unknown): Omit<CourseObject, 'student_hash'> | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AcademicError(400, 'courseObject must be an object')
  const o = raw as Record<string, unknown>
  const keys = ['slo', 'curriculum_id', 'institution_id', 'course', 'term'] as const
  for (const k of keys) {
    if (typeof o[k] !== 'string') throw new AcademicError(400, `courseObject.${k} must be a string`)
  }
  return {
    slo: o.slo as string,
    curriculum_id: o.curriculum_id as string,
    institution_id: o.institution_id as string,
    course: o.course as string,
    term: o.term as string,
  }
}

/**
 * The student must be active on this campus, linked (student hash and wallet), and the wallet
 * must be the one the request names. 409 otherwise.
 */
async function requireLinkedStudent(deps: BadgeRequestDeps, studentRowId: number, campusId: number, wallet: string): Promise<StudentRecord> {
  let s: StudentRecord
  try {
    s = await deps.students.getStudent(studentRowId)
  } catch (e) {
    if (e instanceof AcademicError && e.status === 404) throw new AcademicError(409, 'That student is not on this campus')
    throw e
  }
  if (s.campusId !== campusId) throw new AcademicError(409, 'That student is not on this campus')
  if (s.archivedAt) throw new AcademicError(409, 'That student is archived')
  if (!s.studentHash || !s.walletAddress) {
    throw new AcademicError(409, 'Link the student (student hash and wallet) before recording a badge request')
  }
  if (s.walletAddress !== wallet) {
    throw new AcademicError(409, 'The requesting wallet is not the wallet linked to this student on this campus')
  }
  return s
}

/**
 * POST /api/badge-requests — the campus records a badge request for a linked student.
 * Body: { campusId, studentRowId, walletAddress, requestHash?, courseObject?, walletVerified? }.
 * walletAddress must be the student's linked wallet. walletVerified: true records that the campus
 * verified the student's identity and that the wallet is theirs (needed before approve).
 * With courseObject, the request hash is mC Wallet's badge id for it and the student hash.
 */
export async function createBadgeRequest(deps: BadgeRequestDeps, body: unknown, requestedBy: string | null) {
  const o = requireObject(body)
  rejectUnknown(o, ['campusId', 'studentRowId', 'walletAddress', 'requestHash', 'courseObject', 'walletVerified'])
  assertNotMainnet(deps.network)
  const campusId = parseId(o.campusId, 'campusId')
  const studentRowId = parseId(o.studentRowId, 'studentRowId')
  const wallet = validateAlgorandAddress(o.walletAddress)
  if (o.walletVerified !== undefined && typeof o.walletVerified !== 'boolean') {
    throw new AcademicError(400, 'walletVerified must be true or false')
  }
  const courseObject = parseCourseObject(o.courseObject)
  const given = o.requestHash === undefined || o.requestHash === null ? null : validateRequestHash(o.requestHash)

  const campus = await deps.catalog.getCampus(campusId)
  if (campus.archivedAt) throw new AcademicError(409, 'Cannot record badge requests on an archived campus')
  const student = await requireLinkedStudent(deps, studentRowId, campusId, wallet)

  let requestHash: string
  let hashVerified = false
  if (courseObject) {
    requestHash = badgeRequestId({ ...courseObject, student_hash: student.studentHash as string })
    if (given && given !== requestHash) {
      throw new AcademicError(409, 'The request hash does not match this course object and the student hash')
    }
    hashVerified = true
  } else {
    requestHash = given ?? randomBytes(24).toString('hex')
  }
  return deps.requests.create({
    campusId,
    requestHash,
    studentRowId: student.id,
    walletAddress: wallet,
    hashVerified,
    requestedBy,
    walletVerified: o.walletVerified === true,
  })
}

/**
 * POST /api/badge-requests/verify — record that the campus verified the student's identity and
 * that the request's wallet is theirs. Body: { campusId, requestHash }. Re-checks that the
 * wallet is still the one linked to an active student. Idempotent.
 */
export async function verifyBadgeRequestWallet(deps: BadgeRequestDeps, body: unknown, verifiedBy: string | null) {
  const o = requireObject(body)
  rejectUnknown(o, ['campusId', 'requestHash'])
  // Same MainNet block as create and approve, before anything is stored.
  assertNotMainnet(deps.network)
  const campusId = parseId(o.campusId, 'campusId')
  const requestHash = validateRequestHash(o.requestHash)
  await deps.catalog.getCampus(campusId)
  const req = await deps.requests.findByHash(campusId, requestHash)
  if (!req) throw new AcademicError(404, 'No badge request with that hash on this campus')
  await requireLinkedStudent(deps, req.studentRowId, campusId, req.walletAddress)
  return deps.requests.markWalletVerified(req.id, verifiedBy)
}

/**
 * Approve one off-chain request. Body: { campusId, requestHash, courseId, term, sessionAsa, slo?, courseObject? }.
 * sessionAsa is the ASA id of the session's SLO text (note field `session_asa`).
 * The request must be campus-verified and its wallet still linked to the active student.
 * If courseObject (mC Wallet's CourseObject without student_hash) is given, the request hash must
 * match it with the student's hash, or the approve is refused.
 * Read-only chain checks (mocked in tests): MainNet genesis → 409; node down → 503; the student
 * wallet not opted in to mC Token → 409; the Treasury holding 0 → 409. Nothing is stored then.
 */
export async function approveBadgeRequest(deps: BadgeRequestDeps, body: unknown, approvedBy: string | null) {
  const o = requireObject(body)
  rejectUnknown(o, ['campusId', 'requestHash', 'courseId', 'term', 'sessionAsa', 'slo', 'courseObject'])

  assertNotMainnet(deps.network)
  const campusId = parseId(o.campusId, 'campusId')
  const requestHash = validateRequestHash(o.requestHash)
  const courseId = parseId(o.courseId, 'courseId')
  const term = validateTerm(o.term)
  const sessionAsa = validateSessionAsa(o.sessionAsa)
  const slo = validateSlo(o.slo)
  const courseObject = parseCourseObject(o.courseObject)
  const assetId = deps.mcTokenAsaId ?? MC_TOKEN_ASA_ID

  const campus = await deps.catalog.getCampus(campusId)
  if (campus.archivedAt) throw new AcademicError(409, 'Cannot approve badges on an archived campus')
  const course = await deps.catalog.getCourse(courseId)
  if (course.campusId !== undefined && course.campusId !== campusId) {
    throw new AcademicError(409, 'That course does not belong to this campus')
  }
  const request = await deps.requests.findByHash(campusId, requestHash)
  if (!request) throw new AcademicError(404, 'No badge request with that hash on this campus')
  const active = await deps.issuances.findByRequest(campusId, requestHash)
  if (active) throw alreadyApprovedError(active)
  if (!request.walletVerifiedAt) throw new AcademicError(409, WALLET_NOT_VERIFIED_MESSAGE)
  const student = await requireLinkedStudent(deps, request.studentRowId, campusId, request.walletAddress)

  let hashVerified = request.hashVerified
  if (courseObject) {
    const expected = badgeRequestId({ ...courseObject, student_hash: student.studentHash as string })
    if (expected !== requestHash) {
      throw new AcademicError(409, 'The request hash does not match this course object and the student hash')
    }
    hashVerified = true
  }

  const issuer = deps.issuerForCampus(campus)
  if (!issuer) {
    throw new AcademicError(409, TREASURY_NOT_CONFIGURED_MESSAGE)
  }

  // Oversize seal note → 400 before any chain read.
  const { note, json } = buildArc69Note({
    institutionId: campus.code.toLowerCase(),
    courseCode: course.code,
    courseName: course.name,
    term,
    requestHash,
    studentHash: student.studentHash as string,
    sessionAsa,
    slo,
  })

  // algod params: node unavailable → 503, MainNet genesis id/hash → 409. Nothing is stored on refusal.
  await confirmNotMainnetParams(deps.fetchParams)

  let holdings: McTokenHoldings
  try {
    holdings = await deps.readHoldings({ assetId, issuer, student: request.walletAddress })
  } catch (e) {
    if (e instanceof AcademicError) throw e
    console.error('[badge-requests] could not read mC Token holdings:', e)
    throw new AcademicError(503, HOLDINGS_UNAVAILABLE_MESSAGE)
  }
  if (holdings.freeze !== issuer || holdings.clawback !== issuer) {
    throw new AcademicError(409, treasuryRolesMessage(assetId))
  }
  if (holdings.decimals !== 0) throw new AcademicError(409, decimalsMessage(assetId))
  if (!holdings.student.optedIn) throw new AcademicError(409, notOptedInMessage(assetId))
  if (!holdings.treasury.optedIn || BigInt(holdings.treasury.amount) < BigInt(1)) {
    throw new AcademicError(409, treasuryEmptyMessage(assetId))
  }

  return deps.issuances.approve({
    campusId,
    requestHash,
    studentRowId: student.id,
    courseId,
    sessionAsa,
    walletAddress: request.walletAddress,
    issuerAddress: issuer,
    term,
    hashVerified,
    note,
    noteJson: json,
    network: deps.network,
    approvedBy,
    assetId,
    // A frozen student holding (a later metaBADGE) or a frozen Treasury holding cannot take a plain
    // transfer; the repo then builds the clawback-authority transfer.
    holdingFrozen: holdings.student.frozen || holdings.treasury.frozen,
  })
}
