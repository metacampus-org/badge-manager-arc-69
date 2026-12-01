/**
 * Badge-request queue and approval for the Badge Manager (web and iOS).
 *
 * Requests come from the badge app on chain (create_badge_request, read via
 * algod + indexer). Approving one reserves a blank mC Token from the Treasury pool and
 * stores the unsigned seal group [acfg note, axfer to student, afrz]; recording the
 * signed group's transaction id marks the metaBADGE sealed. Nothing is signed or sent
 * here. TestNet only for now (see issuance-network.ts). Deps are injected so the logic
 * can be tested without a network.
 */
import { AcademicError, parseId } from './academic-structure'
import type { ChainBadgeRequest, ChainQueueResult } from './badge-chain-queue'
import {
  type BadgeIssuanceRecord,
  type BadgeIssuanceRepo,
  type CourseObject,
  badgeRequestId,
  buildArc69Note,
  validateSessionAsa,
  validateRequestHash,
  validateSlo,
  validateTerm,
} from './badge-issuance'
import { assertNotMainnet, confirmNotMainnetParams, type GenesisParams } from './issuance-network'
import type { CatalogStore } from './storage/types'
import type { StudentRecord, StudentStore } from './storage/student-types'

export interface BadgeRequestDeps {
  catalog: CatalogStore
  students: StudentStore
  issuances: BadgeIssuanceRepo
  readChain: () => Promise<ChainQueueResult>
  issuerForCampus: (campus: { id: number; code: string }) => string | null
  studentIdVerify: boolean
  network: string
  /** algod params (genesis id/hash). Checked before an approval is persisted; MainNet → 409, unreachable → 503. */
  fetchParams: () => Promise<GenesisParams>
}

export interface BadgeRequestView {
  requestHash: string
  sender: string | null
  requestedAt: number | null
  txId: string | null
  student: Pick<StudentRecord, 'id' | 'studentId' | 'studentHash'> | null
  issuance: Pick<BadgeIssuanceRecord, 'id' | 'status' | 'asaId' | 'courseId' | 'sessionAsa' | 'term' | 'approvedAt'> | null
}

function studentView(s: StudentRecord | null): BadgeRequestView['student'] {
  return s ? { id: s.id, studentId: s.studentId, studentHash: s.studentHash } : null
}

function issuanceView(i: BadgeIssuanceRecord | null): BadgeRequestView['issuance'] {
  return i ? { id: i.id, status: i.status, asaId: i.asaId, courseId: i.courseId, sessionAsa: i.sessionAsa, term: i.term, approvedAt: i.approvedAt } : null
}

export async function listBadgeRequests(deps: BadgeRequestDeps, campusId: number) {
  await deps.catalog.getCampus(campusId)
  const chain = await deps.readChain()
  const issued = await deps.issuances.list(campusId)
  const byHash = new Map<string, BadgeIssuanceRecord>()
  for (const i of issued) {
    const cur = byHash.get(i.requestHash)
    if (!cur || (cur.status === 'released' && i.status !== 'released')) byHash.set(i.requestHash, i)
  }
  let hidden = 0
  const requests: BadgeRequestView[] = []
  for (const r of chain.requests) {
    const hash = typeof r.hash === 'string' ? r.hash.toLowerCase() : ''
    const linked = r.sender ? await deps.students.findActiveStudentByWallet(r.sender, campusId) : null
    if (deps.studentIdVerify && !linked) {
      hidden++
      continue
    }
    requests.push({
      requestHash: hash,
      sender: r.sender ?? null,
      requestedAt: r.requestedAt ?? null,
      txId: r.txId ?? null,
      student: studentView(linked),
      issuance: issuanceView(byHash.get(hash) ?? null),
    })
  }
  return {
    appId: chain.appId,
    notices: chain.notices,
    studentIdVerify: deps.studentIdVerify,
    hiddenUnlinked: hidden,
    requests,
    issuances: issued,
  }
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
 * Approve one on-chain request. Body: { campusId, requestHash, courseId, term, sessionAsa, slo?, courseObject? }.
 * sessionAsa is the ASA id of the session's SLO text (note field `session_asa`).
 * Reserves one blank mC Token (409 if the pool is empty) and queues the unsigned seal group.
 * The requester (the request's on-chain sender) must be linked to an active student on this campus.
 * If courseObject (mC Wallet's CourseObject without student_hash) is given, the request hash must
 * match it with the linked student's hash, or the approve is refused.
 */
export async function approveBadgeRequest(deps: BadgeRequestDeps, body: unknown, approvedBy: string | null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AcademicError(400, 'Request body must be a JSON object')
  }
  const o = body as Record<string, unknown>
  const allowed = new Set(['campusId', 'requestHash', 'courseId', 'term', 'sessionAsa', 'slo', 'courseObject'])
  const unknown = Object.keys(o).filter((k) => !allowed.has(k))
  if (unknown.length) throw new AcademicError(400, `Unknown field(s): ${unknown.join(', ')}`)

  assertNotMainnet(deps.network)
  const campusId = parseId(o.campusId, 'campusId')
  const requestHash = validateRequestHash(o.requestHash)
  const courseId = parseId(o.courseId, 'courseId')
  const term = validateTerm(o.term)
  const sessionAsa = validateSessionAsa(o.sessionAsa)
  const slo = validateSlo(o.slo)
  const courseObject = parseCourseObject(o.courseObject)

  const campus = await deps.catalog.getCampus(campusId)
  if (campus.archivedAt) throw new AcademicError(409, 'Cannot approve badges on an archived campus')
  const course = await deps.catalog.getCourse(courseId)
  if (course.campusId !== undefined && course.campusId !== campusId) {
    throw new AcademicError(409, 'That course does not belong to this campus')
  }
  if (await deps.issuances.findByRequest(campusId, requestHash)) {
    throw new AcademicError(409, 'This badge request is already approved on this campus')
  }

  // algod params first: node unavailable → 503, MainNet genesis id/hash → 409. This runs BEFORE the
  // chain read and lookup, so an algod outage is a 503 (not a misleading 404) and nothing is stored.
  await confirmNotMainnetParams(deps.fetchParams)

  const chain = await deps.readChain()
  const onChain: ChainBadgeRequest | undefined = chain.requests.find(
    (r) => typeof r.hash === 'string' && r.hash.toLowerCase() === requestHash
  )
  if (!onChain) {
    throw new AcademicError(404, 'No badge request with that hash on the badge app', { notices: chain.notices })
  }
  if (!onChain.sender) {
    throw new AcademicError(409, 'The requester wallet is not known yet (indexer). Try again shortly.')
  }
  const student = await deps.students.findActiveStudentByWallet(onChain.sender, campusId)
  if (!student || !student.studentHash) {
    throw new AcademicError(409, 'The requester wallet is not linked to an active student on this campus')
  }

  let hashVerified = false
  if (courseObject) {
    const expected = badgeRequestId({ ...courseObject, student_hash: student.studentHash })
    if (expected !== requestHash) {
      throw new AcademicError(409, 'The request hash does not match this course object and the student hash')
    }
    hashVerified = true
  }

  const issuer = deps.issuerForCampus(campus)
  if (!issuer) {
    throw new AcademicError(
      409,
      'Issuer (Treasury) address is not configured. Set CAMPUS_TREASURY_ADDRESSES or NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS.'
    )
  }

  const { note, json } = buildArc69Note({
    institutionId: campus.code.toLowerCase(),
    courseCode: course.code,
    courseName: course.name,
    term,
    requestHash,
    studentHash: student.studentHash,
    sessionAsa,
    slo,
  })
  // The MainNet genesis guard already ran above (before the chain lookup); nothing is stored on refusal.
  return deps.issuances.approve({
    campusId,
    requestHash,
    studentRowId: student.id,
    courseId,
    sessionAsa,
    walletAddress: student.walletAddress as string,
    issuerAddress: issuer,
    term,
    hashVerified,
    note,
    noteJson: json,
    network: deps.network,
    approvedBy,
  })
}
