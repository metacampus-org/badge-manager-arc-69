/**
 * Student-filed badge requests (off-chain).
 *
 * The student portal files a badge request in the app database (badge_requests), the same rows
 * the University Admin queue reads. Nothing is written on chain and the legacy badge app is not
 * used. A student-filed request is never verified: the campus verifies the student's identity and
 * wallet (walletVerifiedAt / verifiedBy) before approve.
 *
 * Auth: the student portal has no sign-in. The request names the connected wallet, and it is
 * accepted only when that wallet is linked to an active student on a campus. Because the wallet
 * is not proven to the server, a student-filed request is always unverified, so it cannot be
 * approved until the campus has checked the student and the wallet.
 */
import { AcademicError } from './academic-structure'
import type { CatalogStore } from './storage/types'
import type { StudentStore, StudentRecord } from './storage/student-types'
import { isOpenWalletIndexViolation, type BadgeRequestRepo, type BadgeRequestRecord } from './badge-requests'
import type { BadgeIssuanceRepo, IssuanceStatus } from './badge-issuance'
import { MC_TOKEN_ASA_ID } from './badge-issuance'
import { assertNotMainnet, confirmNotMainnetParams, NETWORK_UNCONFIRMED_MESSAGE, type GenesisParams } from './issuance-network'
import { randomBytes } from 'node:crypto'
import algosdk from 'algosdk'

export const STUDENT_NOT_LINKED_MESSAGE =
  'This wallet is not linked to a student on any campus. Ask your campus to link your wallet, then file the request again.'
export const STUDENT_REQUEST_OPEN_MESSAGE =
  'You already have a badge request waiting with your campus. It is shown under My Badge Requests.'
export const STUDENT_PICK_CAMPUS_MESSAGE = 'This wallet is linked on more than one campus. Pick the campus for this request.'

export type StudentRequestStage =
  | 'pending_verification'
  | 'awaiting_approval'
  | 'seal_queued'
  | 'sealed'
  | 'released'

export interface StudentRequestView {
  id: number
  requestHash: string
  campusId: number
  campusName: string | null
  requestedAt: string
  /** "student" when filed from the student portal, "campus" when recorded by an admin. */
  filedBy: 'student' | 'campus'
  stage: StudentRequestStage
}

export interface StudentCampusOption {
  campusId: number
  campusName: string
}

export interface StudentBadgeRequestDeps {
  catalog: Pick<CatalogStore, 'getCampus'>
  students: Required<Pick<StudentStore, 'listActiveStudentsByWallet'>>
  requests: BadgeRequestRepo
  issuances: BadgeIssuanceRepo
  network: string
  /** Read-only: true/false when algod answered, null when it could not be read. */
  readOptIn: (wallet: string, assetId: number) => Promise<boolean | null>
  mcTokenAsaId?: number
  /** algod params, for the genesis-id/genesis-hash MainNet check (same as approve). */
  fetchParams?: () => Promise<GenesisParams>
}

function validateWallet(raw: unknown): string {
  if (typeof raw !== 'string' || !algosdk.isValidAddress(raw.trim())) {
    throw new AcademicError(400, 'walletAddress must be a valid Algorand address')
  }
  return raw.trim()
}

async function linkedStudents(deps: StudentBadgeRequestDeps, wallet: string): Promise<StudentRecord[]> {
  const rows = await deps.students.listActiveStudentsByWallet(wallet)
  return rows.filter((s) => !s.archivedAt && s.walletAddress === wallet && !!s.studentHash)
}

async function campusNames(deps: StudentBadgeRequestDeps, ids: number[]): Promise<Map<number, string>> {
  const m = new Map<number, string>()
  for (const id of new Set(ids)) {
    try {
      m.set(id, (await deps.catalog.getCampus(id)).name)
    } catch {
      // campus gone: leave unnamed
    }
  }
  return m
}

async function issuanceStatusByHash(deps: StudentBadgeRequestDeps, campusId: number): Promise<Map<string, IssuanceStatus>> {
  const m = new Map<string, IssuanceStatus>()
  for (const i of await deps.issuances.list(campusId)) {
    const cur = m.get(i.requestHash)
    if (!cur || cur === 'released') m.set(i.requestHash, i.status)
  }
  return m
}

function stageOf(r: BadgeRequestRecord, status: IssuanceStatus | undefined): StudentRequestStage {
  if (status === 'sealed') return 'sealed'
  if (status === 'seal_queued') return 'seal_queued'
  if (!r.walletVerifiedAt) return 'pending_verification'
  if (status === 'released') return 'released'
  return 'awaiting_approval'
}

/** Requests for this wallet on the campuses where it is linked. */
async function requestsForWallet(deps: StudentBadgeRequestDeps, wallet: string, linked: StudentRecord[]) {
  const campusIds = new Set(linked.map((s) => s.campusId))
  const names = await campusNames(deps, [...campusIds])
  const out: { record: BadgeRequestRecord; stage: StudentRequestStage; campusName: string | null }[] = []
  for (const campusId of campusIds) {
    const statuses = await issuanceStatusByHash(deps, campusId)
    for (const r of await deps.requests.list(campusId)) {
      if (r.walletAddress !== wallet) continue
      out.push({ record: r, stage: stageOf(r, statuses.get(r.requestHash)), campusName: names.get(campusId) ?? null })
    }
  }
  out.sort((a, b) => (a.record.requestedAt < b.record.requestedAt ? 1 : -1))
  return out
}

export async function getStudentBadgeRequests(deps: StudentBadgeRequestDeps, walletRaw: unknown) {
  const wallet = validateWallet(walletRaw)
  const assetId = deps.mcTokenAsaId ?? MC_TOKEN_ASA_ID
  const linked = await linkedStudents(deps, wallet)
  const names = await campusNames(deps, linked.map((s) => s.campusId))
  const campuses: StudentCampusOption[] = linked.map((s) => ({
    campusId: s.campusId,
    campusName: names.get(s.campusId) ?? `Campus ${s.campusId}`,
  }))
  let optedIn: boolean | null = null
  try {
    optedIn = await deps.readOptIn(wallet, assetId)
  } catch {
    optedIn = null
  }
  const rows = await requestsForWallet(deps, wallet, linked)
  const requests: StudentRequestView[] = rows.map(({ record: r, stage, campusName }) => ({
    id: r.id,
    requestHash: r.requestHash,
    campusId: r.campusId,
    campusName,
    requestedAt: r.requestedAt,
    filedBy: r.requestedBy === null ? 'student' : 'campus',
    stage,
  }))
  return { walletAddress: wallet, linked: linked.length > 0, campuses, mcTokenAsaId: assetId, optedIn, requests }
}

/**
 * POST body: { walletAddress, campusId? }. Creates one unverified off-chain request (201).
 * Refused (409) on MainNet, when the wallet is not linked, when it is linked on several campuses
 * and no campusId is given, or when an earlier request of this wallet is still open.
 */
export async function fileStudentBadgeRequest(deps: StudentBadgeRequestDeps, body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AcademicError(400, 'Request body must be a JSON object')
  const o = body as Record<string, unknown>
  const unknown = Object.keys(o).filter((k) => k !== 'walletAddress' && k !== 'campusId')
  if (unknown.length) throw new AcademicError(400, `Unknown field(s): ${unknown.join(', ')}`)
  assertNotMainnet(deps.network)
  // Student filing is a write: confirm with algod that the network is not MainNet, like approve.
  if (!deps.fetchParams) throw new AcademicError(503, NETWORK_UNCONFIRMED_MESSAGE)
  await confirmNotMainnetParams(deps.fetchParams)
  const wallet = validateWallet(o.walletAddress)
  let campusId: number | null = null
  if (o.campusId !== undefined && o.campusId !== null) {
    campusId = typeof o.campusId === 'number' ? o.campusId : Number.NaN
    if (!Number.isInteger(campusId) || campusId <= 0) throw new AcademicError(400, 'campusId must be a positive integer')
  }
  const linked = await linkedStudents(deps, wallet)
  if (linked.length === 0) throw new AcademicError(404, STUDENT_NOT_LINKED_MESSAGE)
  let student: StudentRecord
  if (campusId !== null) {
    const s = linked.find((x) => x.campusId === campusId)
    if (!s) throw new AcademicError(404, STUDENT_NOT_LINKED_MESSAGE)
    student = s
  } else if (linked.length > 1) {
    throw new AcademicError(409, STUDENT_PICK_CAMPUS_MESSAGE)
  } else {
    student = linked[0]
  }
  const campus = await deps.catalog.getCampus(student.campusId)
  if (campus.archivedAt) throw new AcademicError(409, 'This campus is archived and is not taking badge requests')

  const open = (await requestsForWallet(deps, wallet, [student])).some(({ stage }) => stage !== 'sealed')
  if (open) throw new AcademicError(409, STUDENT_REQUEST_OPEN_MESSAGE)

  const created = await deps.requests.create({
    campusId: student.campusId,
    requestHash: randomBytes(24).toString('hex'),
    studentRowId: student.id,
    walletAddress: wallet,
    hashVerified: false,
    requestedBy: null,
    walletVerified: false,
    studentFiled: true,
  }).catch((e: unknown) => {
    if (e instanceof AcademicError && e.status === 409 && isOpenWalletIndexViolation(e)) {
      throw new AcademicError(409, STUDENT_REQUEST_OPEN_MESSAGE)
    }
    throw e
  })
  return {
    id: created.id,
    requestHash: created.requestHash,
    campusId: created.campusId,
    campusName: campus.name,
    requestedAt: created.requestedAt,
    filedBy: 'student' as const,
    stage: 'pending_verification' as const,
  }
}
