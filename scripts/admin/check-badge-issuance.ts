/**
 * Unit checks for badge requests → ARC-69 issuance (approve, unsigned mint, delivery group).
 * No HTTP server, no network, nothing signed or sent.
 *
 *   node --import tsx scripts/admin/check-badge-issuance.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import algosdk from 'algosdk'
import { AcademicError, AcademicStructureRepo, ACADEMIC_SCHEMA_VERSION, ensureAcademicSchema } from '../../lib/academic-structure'
import { StudentRecordsRepo } from '../../lib/student-records'
import {
  BadgeIssuanceRepo,
  MAX_BADGE_NOTE_BYTES,
  badgeRequestId,
  buildArc69Note,
  canonicalJson,
  deliveryTxns,
  encodeUnsigned,
  mintTxn,
} from '../../lib/badge-issuance'
import { approveBadgeRequest, listBadgeRequests, type BadgeRequestDeps } from '../../lib/badge-request-api'
import type { ChainQueueResult } from '../../lib/badge-chain-queue'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
async function rejects(p: () => Promise<unknown> | unknown, status: number, label: string) {
  try {
    await p()
    ok(false, label, 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === status, label, e instanceof AcademicError ? `${e.status} ${e.message}` : String(e))
  }
}

const params: algosdk.SuggestedParams = {
  flatFee: true,
  fee: BigInt(1000),
  minFee: BigInt(1000),
  firstValid: BigInt(1000),
  lastValid: BigInt(2000),
  genesisID: 'testnet-v1.0',
  genesisHash: Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64'),
}

const work = mkdtempSync(join(tmpdir(), 'mc-badges-'))
async function main() {
  const db = new Database(join(work, 'metacampus.db'))
  ensureAcademicSchema(db)
  ok(Number(db.pragma('user_version', { simple: true })) === ACADEMIC_SCHEMA_VERSION && ACADEMIC_SCHEMA_VERSION === 4, 'schema is v4')
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name)
  ok(tables.includes('badge_issuances'), 'badge_issuances table exists')

  // Parity with mC Wallet BadgeID.swift: sorted keys, no slash escaping, sha256 hex, first 48.
  const co = { term: 'Fall 2026', course: 'CS101', slo: 'a/b', institution_id: 'nth', curriculum_id: 'cs', student_hash: '0xabc' }
  ok(canonicalJson(co) === '{"course":"CS101","curriculum_id":"cs","institution_id":"nth","slo":"a/b","student_hash":"0xabc","term":"Fall 2026"}', 'canonical JSON sorts keys and keeps slashes')
  const id = badgeRequestId(co)
  ok(/^[0-9a-f]{48}$/.test(id), 'badge request id is 48 lowercase hex', id)

  const catalog = new AcademicStructureRepo(db)
  const students = new StudentRecordsRepo(db)
  const issuances = new BadgeIssuanceRepo(db)
  ok(!('delete' in issuances) && !('revoke' in issuances), 'issuance store has no delete or revoke')
  const north = catalog.createCampus({ name: 'North Campus', code: 'NTH' })
  const south = catalog.createCampus({ name: 'South Campus', code: 'STH' })
  const dept = catalog.createDepartment({ campusId: north.id, name: 'Computer Science', code: 'CS' })
  const southDept = catalog.createDepartment({ campusId: south.id, name: 'Math', code: 'MATH' })
  const course = catalog.createCourse({ departmentId: dept.id, name: 'Intro to Programming', code: 'CS101', credits: 4 })
  const southCourse = catalog.createCourse({ departmentId: southDept.id, name: 'Calculus', code: 'MATH1', credits: 3 })

  const issuer = algosdk.generateAccount().addr.toString()
  const wallet = algosdk.generateAccount().addr.toString()
  const stranger = algosdk.generateAccount().addr.toString()
  const studentHash = '0x' + 'ab'.repeat(32)
  const s = students.createStudent({ campusId: north.id, studentId: 'S10001' })
  students.linkStudent(s.id, { studentHash, walletAddress: wallet })

  const courseObject = { slo: 'Write programs', curriculum_id: 'cs', institution_id: 'nth', course: 'CS101', term: 'Fall 2026' }
  const reqHash = badgeRequestId({ ...courseObject, student_hash: studentHash })
  const strangerHash = 'f'.repeat(48)
  const noSenderHash = 'e'.repeat(48)
  const chain: ChainQueueResult = {
    appId: 777395328,
    notices: [],
    requests: [
      { hash: reqHash, requestedAt: 1, approved: false, approvedAt: null, sender: wallet, txId: 'TX1', round: 10 },
      { hash: strangerHash, requestedAt: 2, approved: false, approvedAt: null, sender: stranger, txId: 'TX2', round: 11 },
      { hash: noSenderHash, requestedAt: 3, approved: false, approvedAt: null, sender: null, txId: null, round: null },
    ],
  } as unknown as ChainQueueResult
  let chainCalls = 0
  const deps = (over: Partial<BadgeRequestDeps> = {}): BadgeRequestDeps => ({
    catalog,
    students,
    issuances,
    readChain: async () => {
      chainCalls++
      return chain
    },
    issuerForCampus: () => issuer,
    studentIdVerify: false,
    network: 'testnet',
    ...over,
  })

  const listed = await listBadgeRequests(deps(), north.id)
  ok(listed.requests.length === 3 && listed.hiddenUnlinked === 0, 'list shows all chain requests when STUDENT_ID_VERIFY is off')
  ok(listed.requests[0].student?.studentId === 'S10001' && listed.requests[1].student === null, 'list joins the linked student by sender wallet')
  const verified = await listBadgeRequests(deps({ studentIdVerify: true }), north.id)
  ok(verified.requests.length === 1 && verified.hiddenUnlinked === 2, 'STUDENT_ID_VERIFY hides unlinked requesters and counts them')
  const southList = await listBadgeRequests(deps({ studentIdVerify: true }), south.id)
  ok(southList.requests.length === 0, 'a student linked on North is not shown as linked on South')

  const body = { campusId: north.id, requestHash: reqHash, courseId: course.id, term: 'Fall 2026', slo: ['Write programs'] }
  await rejects(() => approveBadgeRequest(deps(), { ...body, extra: 1 }, null), 400, 'unknown body field → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'XYZ' }, null), 400, 'bad request hash → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'a'.repeat(48) }, null), 404, 'hash not on chain → 404')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: noSenderHash }, null), 409, 'unknown sender → 409')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: strangerHash }, null), 409, 'unlinked requester → 409')
  await rejects(() => approveBadgeRequest(deps(), { ...body, courseId: southCourse.id }, null), 409, 'course from another campus → 409')
  await rejects(() => approveBadgeRequest(deps({ issuerForCampus: () => null }), body, null), 409, 'no Treasury/issuer configured → 409')
  await rejects(
    () => approveBadgeRequest(deps(), { ...body, courseObject: { ...courseObject, term: 'Spring 2027' } }, null),
    409,
    'course object that does not hash to the request → 409'
  )
  await rejects(
    () => approveBadgeRequest(deps(), { ...body, slo: ['x'.repeat(MAX_BADGE_NOTE_BYTES)] }, null),
    400,
    'ARC-69 note over 1024 bytes → 400'
  )
  ok(issuances.list(north.id).length === 0, 'rejected approvals store nothing')

  const rec = await approveBadgeRequest(deps(), { ...body, courseObject }, 'advisor@example.edu')
  ok(rec.status === 'mint_queued' && rec.hashVerified === true && rec.walletAddress === wallet && rec.issuerAddress === issuer, 'approve queues the mint, verified against the student hash')
  ok(rec.note.standard === 'arc69' && rec.note.properties.request_id === reqHash && rec.note.properties.institution_id === 'nth', 'ARC-69 note carries request id and institution')
  ok(!JSON.stringify(rec.note).includes(studentHash) && !JSON.stringify(rec.note).includes('S10001'), 'note has no student hash or Student ID')
  const m = rec.mint
  ok(m.total === 1 && m.decimals === 0 && m.manager === issuer && m.freeze === issuer && m.reserve === '' && m.clawback === '' && m.signed === false, 'unsigned mint: total 1, decimals 0, freeze+manager = issuer, no clawback')
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'second approval of the same request → 409')

  const mt = mintTxn(m, params)
  ok(mt.type === algosdk.TransactionType.acfg && mt.sender.toString() === issuer, 'mint txn is acfg from issuer')
  ok(mt.assetConfig?.total === BigInt(1) && mt.assetConfig?.decimals === 0 && mt.assetConfig?.clawback === undefined, 'mint txn total 1, no clawback')
  ok(Buffer.from(mt.note).toString('utf8') === m.noteJson, 'mint txn note is the ARC-69 JSON')
  ok(encodeUnsigned([mt]).length === 1, 'mint encodes to one unsigned txn')

  await rejects(() => issuances.recordMint(rec.id, 'abc', null), 400, 'bad ASA id → 400')
  const delivered = issuances.recordMint(rec.id, 900001, 'advisor@example.edu')
  ok(delivered.status === 'delivery_queued' && delivered.asaId === 900001, 'recording the mint queues delivery')
  ok(issuances.recordMint(rec.id, 900001, null).status === 'delivery_queued', 'recording the same ASA id again is idempotent')
  await rejects(() => issuances.recordMint(rec.id, 900002, null), 409, 'changing a recorded ASA id → 409')

  const g = delivered.delivery!
  ok(g.atomic && g.signed === false && g.steps.length === 3, 'delivery is one unsigned atomic group of 3')
  ok(g.steps.map((x) => x.type).join(',') === 'axfer,afrz,acfg', 'order: axfer, afrz, acfg', g.steps.map((x) => x.type).join(','))
  const txns = deliveryTxns(g, params)
  const [ax, fz, cf] = txns
  ok(ax.type === algosdk.TransactionType.axfer && ax.assetTransfer?.amount === BigInt(1) && ax.assetTransfer?.receiver.toString() === wallet && ax.assetTransfer?.assetIndex === BigInt(900001), '[0] axfer 1 unit to the student')
  ok(fz.type === algosdk.TransactionType.afrz && fz.assetFreeze?.frozen === true && fz.assetFreeze?.freezeAccount.toString() === wallet, '[1] afrz freezes the student holding')
  ok(cf.type === algosdk.TransactionType.acfg && cf.assetConfig?.assetIndex === BigInt(900001) && !cf.assetConfig?.manager && !cf.assetConfig?.freeze && !cf.assetConfig?.reserve && !cf.assetConfig?.clawback, '[2] acfg clears freeze, manager, reserve, clawback (not a destroy)')
  ok(txns.every((t) => t.sender.toString() === issuer), 'all three are from the issuer')
  const gid = txns.map((t) => Buffer.from(t.group ?? []).toString('base64'))
  ok(gid[0].length > 0 && gid.every((x) => x === gid[0]), 'all three share one group id')
  ok(encodeUnsigned(txns).length === 3, 'delivery encodes to three unsigned txns')

  // Another campus can approve the same hash separately (decision a), but must have the student linked there.
  await rejects(() => approveBadgeRequest(deps(), { ...body, campusId: south.id, courseId: southCourse.id }, null), 409, 'South cannot approve a North-linked student')

  // Archived course: still approvable (courses are archive-only, history kept).
  catalog.archiveCourse(course.id)
  const s2 = students.createStudent({ campusId: north.id, studentId: 'S10002' })
  students.linkStudent(s2.id, { studentHash: '0x' + 'cd'.repeat(32), walletAddress: stranger })
  const rec2 = await approveBadgeRequest(deps(), { ...body, requestHash: strangerHash }, null)
  ok(rec2.status === 'mint_queued' && rec2.hashVerified === false, 'archived course can still be approved; no course object → hashVerified false')
  ok(buildArc69Note({ institutionId: 'nth', courseCode: 'C', courseName: 'N', term: 't', requestHash: reqHash, slo: [] }).bytes <= MAX_BADGE_NOTE_BYTES, 'small note fits')
  ok(chainCalls > 0, 'chain reader is injected')
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    rmSync(work, { recursive: true, force: true })
    console.log(failures ? `\n${failures} FAILED` : '\nALL PASS')
    process.exit(failures ? 1 : 0)
  })
