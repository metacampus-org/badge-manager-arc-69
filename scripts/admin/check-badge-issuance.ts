/**
 * Unit checks for the blank mC Token pool and badge requests → seal group
 * (approve reserves a blank mC Token; unsigned acfg seal, axfer, afrz).
 * No HTTP server, no network, nothing signed or sent.
 *
 *   node --import tsx scripts/admin/check-badge-issuance.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import algosdk from 'algosdk'
import { AcademicError, AcademicStructureRepo, ACADEMIC_SCHEMA_VERSION } from '../../lib/academic-structure'
import { backendLabel, openTestDb, EXPECTED_SCHEMA_VERSION } from './test-db'
import { StudentRecordsRepo } from '../../lib/student-records'
import {
  BadgeIssuanceRepo,
  MAX_BADGE_NOTE_BYTES,
  alreadyApprovedMessage,
  badgeRequestId,
  buildArc69Note,
  canonicalJson,
  encodeUnsigned,
  recordSealedIssuance,
  sealTxns,
  SEAL_NOT_INDEXED_MESSAGE,
  type SealGroupOnChain,
} from '../../lib/badge-issuance'
import {
  BlankMcTokenRepo,
  MAX_BLANK_MINT_PLAN,
  blankMintTxn,
  planBlankMints,
  recordBlankMcToken,
  poolSummary,
  type BlankMcTokenDeps,
  type ChainAssetInfo,
} from '../../lib/blank-mc-tokens'
import { MAINNET_BLOCKED_MESSAGE, MAINNET_GENESIS_HASH_B64, isMainnetLike, isMainnetParams } from '../../lib/issuance-network'
import { getConfiguredNetwork } from '../../lib/algorand-network'
import { ASA_NOT_FOUND_MESSAGE, chainAssetReader, withBlankMintTxns, withUnsignedTxns } from '../../lib/badge-request-server'
import { approveBadgeRequest, listBadgeRequests, type BadgeRequestDeps } from '../../lib/badge-request-api'
import type { ChainQueueResult } from '../../lib/badge-chain-queue'

const require = createRequire(import.meta.url)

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

async function rejectsWith(p: () => Promise<unknown> | unknown, status: number, test: (e: AcademicError) => boolean, label: string) {
  try {
    await p()
    ok(false, label, 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === status && test(e), label, e instanceof AcademicError ? `${e.status} ${e.message}` : String(e))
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
  console.log(`backend: ${backendLabel()}`)
  const t = await openTestDb(work)
  const db = t.db
  ok((await t.schemaVersion()) === EXPECTED_SCHEMA_VERSION && ACADEMIC_SCHEMA_VERSION === 4, `schema is v${EXPECTED_SCHEMA_VERSION} on this backend (SQLite v4, Postgres v5)`)
  const tables = await t.tables()
  ok(tables.includes('badge_issuances') && tables.includes('blank_mc_tokens'), 'badge_issuances and blank_mc_tokens tables exist')

  // Parity with mC Wallet BadgeID.swift: sorted keys, no slash escaping, sha256 hex, first 48.
  const co = { term: 'Fall 2026', course: 'CS101', slo: 'a/b', institution_id: 'nth', curriculum_id: 'cs', student_hash: '0xabc' }
  ok(canonicalJson(co) === '{"course":"CS101","curriculum_id":"cs","institution_id":"nth","slo":"a/b","student_hash":"0xabc","term":"Fall 2026"}', 'canonical JSON sorts keys and keeps slashes')
  const id = badgeRequestId(co)
  ok(/^[0-9a-f]{48}$/.test(id), 'badge request id is 48 lowercase hex', id)

  const catalog = new AcademicStructureRepo(db)
  const students = new StudentRecordsRepo(db)
  const issuances = new BadgeIssuanceRepo(db)
  const pool = new BlankMcTokenRepo(db)
  ok(!('delete' in issuances) && !('revoke' in issuances) && !('delete' in pool) && !('release' in pool), 'issuance store and pool have no delete, revoke or release')
  const north = await catalog.createCampus({ name: 'North Campus', code: 'NTH' })
  const south = await catalog.createCampus({ name: 'South Campus', code: 'STH' })
  const dept = await catalog.createDepartment({ campusId: north.id, name: 'Computer Science', code: 'CS' })
  const southDept = await catalog.createDepartment({ campusId: south.id, name: 'Math', code: 'MATH' })
  const course = await catalog.createCourse({ departmentId: dept.id, name: 'Intro to Programming', code: 'CS101', credits: 4 })
  const southCourse = await catalog.createCourse({ departmentId: southDept.id, name: 'Calculus', code: 'MATH1', credits: 3 })

  const issuer = algosdk.generateAccount().addr.toString()
  const wallet = algosdk.generateAccount().addr.toString()
  const stranger = algosdk.generateAccount().addr.toString()
  const studentHash = '0x' + 'ab'.repeat(32)
  const s = await students.createStudent({ campusId: north.id, studentId: 'S10001' })
  await students.linkStudent(s.id, { studentHash, walletAddress: wallet })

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
    fetchParams: async () => params,
    ...over,
  })

  const listed = await listBadgeRequests(deps(), north.id)
  ok(listed.requests.length === 3 && listed.hiddenUnlinked === 0, 'list shows all chain requests when STUDENT_ID_VERIFY is off')
  ok(listed.requests[0].student?.studentId === 'S10001' && listed.requests[1].student === null, 'list joins the linked student by sender wallet')
  const verified = await listBadgeRequests(deps({ studentIdVerify: true }), north.id)
  ok(verified.requests.length === 1 && verified.hiddenUnlinked === 2, 'STUDENT_ID_VERIFY hides unlinked requesters and counts them')
  const southList = await listBadgeRequests(deps({ studentIdVerify: true }), south.id)
  ok(southList.requests.length === 0, 'a student linked on North is not shown as linked on South')

  const body = { campusId: north.id, requestHash: reqHash, courseId: course.id, term: 'Fall 2026', sessionAsa: 880001, slo: ['Write programs'] }

  // --- Blank mC Token pool: plan and record ---------------------------------
  const blankDeps = (over: Partial<BlankMcTokenDeps> = {}): BlankMcTokenDeps => ({
    catalog,
    pool,
    issuerForCampus: () => issuer,
    network: 'testnet',
    fetchParams: async () => params,
    ...over,
  })
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'approve with an empty pool → 409')
  try {
    await approveBadgeRequest(deps(), body, null)
  } catch (e) {
    ok(e instanceof AcademicError && e.message === 'No blank mC Token available; mint more first', 'empty-pool message is "No blank mC Token available; mint more first"')
  }
  ok((await issuances.list(north.id)).length === 0, 'empty-pool approval stores nothing')

  const plan = await planBlankMints(blankDeps(), { campusId: north.id, count: 3 })
  ok(plan.mints.length === 3 && (await pool.list(north.id)).length === 0, 'mint plan returns N unsigned mints and stores nothing')
  const bm = plan.mints[0]
  ok(bm.type === 'acfg' && bm.action === 'create' && bm.total === 1 && bm.decimals === 0 && bm.note === null && bm.signed === false, 'blank mint: acfg create, total 1, decimals 0, no note, unsigned')
  ok(bm.unitName === 'mCT' && bm.assetName === 'mC Token' && bm.from === issuer, 'blank mint uses the placeholder unit mCT / name mC Token, from the issuer')
  ok(bm.manager === issuer && bm.freeze === issuer && bm.clawback === issuer && bm.reserve === '', 'blank mint: manager, freeze, clawback = issuer; reserve empty')
  const bt = blankMintTxn(bm, params)
  ok(bt.type === algosdk.TransactionType.acfg && bt.sender.toString() === issuer && (bt.note?.length ?? 0) === 0, 'blank mint txn is acfg from the issuer with an empty note')
  ok(bt.assetConfig?.total === BigInt(1) && bt.assetConfig?.decimals === 0 && bt.assetConfig?.manager?.toString() === issuer && bt.assetConfig?.freeze?.toString() === issuer && bt.assetConfig?.clawback?.toString() === issuer && !bt.assetConfig?.reserve, 'blank mint txn keeps the three roles = issuer, no reserve')
  const bt2 = blankMintTxn(bm, params)
  ok(bt.txID() !== bt2.txID(), 'identical blank mints get distinct ids (random lease)')
  await rejects(() => planBlankMints(blankDeps(), { campusId: north.id, count: MAX_BLANK_MINT_PLAN + 1 }), 400, 'mint plan over the cap → 400')
  await rejects(() => planBlankMints(blankDeps(), { campusId: north.id, count: 0 }), 400, 'mint plan count 0 → 400')
  await rejects(() => planBlankMints(blankDeps(), { campusId: north.id, count: '3' }), 400, 'mint plan count as the string "3" → 400')
  await rejects(() => planBlankMints(blankDeps(), { campusId: north.id, count: 1, extra: 1 }), 400, 'mint plan unknown field → 400')
  await rejects(() => planBlankMints(blankDeps({ issuerForCampus: () => null }), { campusId: north.id, count: 1 }), 409, 'mint plan without a Treasury address → 409')

  await rejects(() => recordBlankMcToken(blankDeps(), { campusId: north.id, asaId: 'abc' }, null), 400, 'record: bad ASA id → 400')
  await rejects(() => recordBlankMcToken(blankDeps({ issuerForCampus: () => null }), { campusId: north.id, asaId: 700001 }, null), 409, 'record without a Treasury address → 409')
  const goodChain: ChainAssetInfo = { creator: issuer, total: BigInt(1), decimals: 0, defaultFrozen: false, manager: issuer, freeze: issuer, clawback: issuer, reserve: null, treasuryHolding: BigInt(1), hasNote: false }
  await rejects(() => recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, hasNote: true }) }), { campusId: north.id, asaId: 700001 }, null), 409, 'record: ASA that already has a note is not blank → 409')
  await rejects(() => recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, clawback: null }) }), { campusId: north.id, asaId: 700001 }, null), 409, 'record: ASA without issuer clawback → 409')
  await rejects(() => recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, treasuryHolding: BigInt(0) }) }), { campusId: north.id, asaId: 700001 }, null), 409, 'record: Treasury does not hold it → 409')
  await rejects(() => recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, total: BigInt(5) }) }), { campusId: north.id, asaId: 700001 }, null), 409, 'record: total not 1 → 409')
  await rejects(() => recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, defaultFrozen: true }) }), { campusId: north.id, asaId: 700001 }, null), 409, 'record: defaultFrozen=true → 409')
  await rejects(() => recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, reserve: issuer }) }), { campusId: north.id, asaId: 700001 }, null), 409, 'record: reserve already set → 409')
  try {
    await recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, defaultFrozen: true }) }), { campusId: north.id, asaId: 700001 }, null)
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && /must not be default-frozen/.test(e.message), 'default-frozen refusal message is clear')
  }
  try {
    await recordBlankMcToken(blankDeps({ readAsset: async () => ({ ...goodChain, reserve: issuer }) }), { campusId: north.id, asaId: 700001 }, null)
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && /reserve must be empty/.test(e.message), 'set-reserve refusal message is clear')
  }
  ok((await pool.list(north.id)).length === 0, 'rejected records store nothing')
  const t1 = await recordBlankMcToken(blankDeps({ readAsset: async () => goodChain }), { campusId: north.id, asaId: 700001 }, 'advisor@example.edu')
  ok(t1.status === 'available' && t1.chainVerified === true && t1.asaId === 700001 && t1.issuerAddress === issuer, 'record: chain-checked blank mC Token joins the pool as available')
  await rejects(() => recordBlankMcToken(blankDeps(), { campusId: north.id, asaId: 700001 }, null), 409, 'record: same ASA id twice → 409')
  const t2 = await recordBlankMcToken(blankDeps({ readAsset: async () => { throw new Error('offline') } }), { campusId: north.id, asaId: 700002 }, null)
  ok(t2.chainVerified === false && !!t2.notice, 'record: an unreachable node records the token as not chain-verified, with a notice')
  const sSummary = poolSummary(await pool.list(north.id))
  ok(sSummary.available === 2 && sSummary.total === 2, 'pool summary counts available tokens')

  // --- Approve ----------------------------------------------------------------
  await rejects(() => approveBadgeRequest(deps(), { ...body, extra: 1 }, null), 400, 'unknown body field → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'XYZ' }, null), 400, 'bad request hash → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, sessionAsa: undefined }, null), 400, 'missing sessionAsa → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, sessionAsa: 0 }, null), 400, 'sessionAsa 0 → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, sessionAsa: '880001' }, null), 400, 'sessionAsa as a string → 400')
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
  ok((await issuances.list(north.id)).length === 0 && poolSummary(await pool.list(north.id)).available === 2, 'rejected approvals store nothing and reserve nothing')
  await rejects(() => approveBadgeRequest(deps({ issuerForCampus: () => stranger }), body, null), 409, 'a pool minted by another issuer is not used → 409')

  const rec = await approveBadgeRequest(deps(), { ...body, courseObject }, 'advisor@example.edu')
  ok(rec.status === 'seal_queued' && rec.hashVerified === true && rec.walletAddress === wallet && rec.issuerAddress === issuer, 'approve queues the seal, verified against the student hash')
  ok(rec.asaId === 700001 && rec.sessionAsa === 880001, 'approve reserved the chain-verified blank mC Token (700001) and kept the session ASA')
  const reserved = (await pool.findByAsa(700001))!
  ok(reserved.status === 'reserved' && reserved.issuanceId === rec.id, 'the blank mC Token is reserved for this issuance')
  const np = rec.note.properties
  ok(rec.note.standard === 'arc69' && np.request_id === reqHash && np.institution_id === 'nth' && np.course_id === 'nth:CS101' && np.term === 'Fall 2026', 'seal note: ARC-69, request id, institution, course, term')
  ok(np.session_asa === 880001 && np.student_hash === studentHash && Array.isArray(np.slo) && np.slo[0] === 'Write programs' && /^[0-9a-f]{64}$/.test(np.slo_sha256), 'seal note carries session_asa, the student hash and the SLOs')
  ok(!JSON.stringify(rec.note).includes('S10001') && !JSON.stringify(rec.note).includes('class' + '_asa'), 'seal note has no Student ID and uses session_asa, not the old name')
  ok(Buffer.byteLength(JSON.stringify(rec.note), 'utf8') <= MAX_BADGE_NOTE_BYTES, 'seal note fits 1024 bytes')
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'second approval of the same request → 409')
  await rejectsWith(
    () => approveBadgeRequest(deps(), body, null),
    409,
    (e) => e.message === alreadyApprovedMessage('seal_queued') && /^Already approved: /.test(e.message) && e.details?.status === 'seal_queued' && e.details?.issuanceId === rec.id,
    'duplicate approve of a seal_queued request: plain "Already approved" 409 naming the waiting seal, with issuanceId and status'
  )
  await rejectsWith(
    () => issuances.approve({ campusId: rec.campusId, requestHash: rec.requestHash, studentRowId: rec.studentRowId, courseId: rec.courseId, sessionAsa: rec.sessionAsa, walletAddress: rec.walletAddress, issuerAddress: rec.issuerAddress, term: rec.term, hashVerified: false, note: rec.note, noteJson: JSON.stringify(rec.note), network: 'testnet' }),
    409,
    (e) => e.message === alreadyApprovedMessage('seal_queued'),
    'repo.approve on an active request (no API pre-check) returns the same plain 409'
  )
  ok(poolSummary(await pool.list(north.id)).available === 1, 'a refused double approval does not reserve a second token')

  const g = rec.seal
  ok(g.atomic && g.signed === false && g.steps.length === 3, 'seal is one unsigned atomic group of 3')
  ok(g.steps.map((x) => x.type).join(',') === 'acfg,axfer,afrz', 'order: acfg (seal), axfer, afrz', g.steps.map((x) => x.type).join(','))
  const txns = sealTxns(g, params)
  const [cf, ax, fz] = txns
  ok(cf.type === algosdk.TransactionType.acfg && cf.assetConfig?.assetIndex === BigInt(700001), '[0] acfg reconfigures the reserved blank mC Token')
  ok(Buffer.from(cf.note).toString('utf8') === JSON.stringify(rec.note), '[0] acfg note is the ARC-69 JSON')
  ok(
    cf.assetConfig?.manager?.toString() === issuer && cf.assetConfig?.freeze?.toString() === issuer && cf.assetConfig?.clawback?.toString() === issuer && !cf.assetConfig?.reserve,
    '[0] acfg restates manager, freeze and clawback = issuer (nothing cleared); reserve stays empty'
  )
  ok(ax.type === algosdk.TransactionType.axfer && ax.assetTransfer?.amount === BigInt(1) && ax.assetTransfer?.receiver.toString() === wallet && ax.assetTransfer?.assetIndex === BigInt(700001), '[1] axfer 1 unit to the student')
  ok(fz.type === algosdk.TransactionType.afrz && fz.assetFreeze?.frozen === true && fz.assetFreeze?.freezeAccount.toString() === wallet && fz.assetFreeze?.assetIndex === BigInt(700001), '[2] afrz freezes the student holding')
  ok(txns.every((t) => t.sender.toString() === issuer), 'all three are from the issuer')
  const gid = txns.map((t) => Buffer.from(t.group ?? []).toString('base64'))
  ok(gid[0].length > 0 && gid.every((x) => x === gid[0]), 'all three share one group id')
  ok(encodeUnsigned(txns).length === 3, 'seal group encodes to three unsigned txns')
  ok(txns.filter((t) => t.type === algosdk.TransactionType.acfg).length === 1, 'no step clears roles: exactly one acfg and it keeps manager, freeze, clawback')

  // Wire round-trip: what a wallet would decode must keep the roles too.
  const decoded = algosdk.decodeUnsignedTransaction(algosdk.encodeUnsignedTransaction(cf))
  ok(decoded.assetConfig?.manager?.toString() === issuer && decoded.assetConfig?.freeze?.toString() === issuer && decoded.assetConfig?.clawback?.toString() === issuer, 'encoded acfg keeps manager, freeze, clawback after decode')

  // --- Pool exclusivity ---------------------------------------------------------
  const s2 = await students.createStudent({ campusId: north.id, studentId: 'S10002' })
  await students.linkStudent(s2.id, { studentHash: '0x' + 'cd'.repeat(32), walletAddress: stranger })
  const rec2 = await approveBadgeRequest(deps(), { ...body, requestHash: strangerHash, sessionAsa: 880002 }, null)
  ok(rec2.asaId === 700002 && rec2.asaId !== rec.asaId && rec2.hashVerified === false, 'second approval reserves the OTHER token; no course object → hashVerified false')
  ok(poolSummary(await pool.list(north.id)).available === 0, 'pool is now empty')
  const s3 = await students.createStudent({ campusId: north.id, studentId: 'S10003' })
  const third = algosdk.generateAccount().addr.toString()
  await students.linkStudent(s3.id, { studentHash: '0x' + 'ef'.repeat(32), walletAddress: third })
  chain.requests.push({ hash: 'd'.repeat(48), requestedAt: 4, approved: false, approvedAt: null, sender: third, txId: 'TX4', round: 12 } as never)
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'd'.repeat(48) }, null), 409, 'third approval with an empty pool → 409')
  ok((await issuances.list(north.id)).length === 2, 'the failed third approval stored nothing')
  // Direct repo race: two reservations for the last token cannot both win.
  const t3 = await recordBlankMcToken(blankDeps(), { campusId: north.id, asaId: 700003 }, null)
  const noteArgs = { campusId: north.id, studentRowId: s3.id, courseId: course.id, sessionAsa: 880003, walletAddress: third, issuerAddress: issuer, term: 'Fall 2026', hashVerified: false, note: rec.note, noteJson: JSON.stringify(rec.note), network: 'testnet' }
  // Started concurrently: SQLite serialises the two transactions; Postgres uses FOR UPDATE SKIP LOCKED.
  const race = await Promise.allSettled([
    issuances.approve({ ...noteArgs, requestHash: 'd'.repeat(48) }),
    issuances.approve({ ...noteArgs, requestHash: 'c'.repeat(48) }),
  ])
  const winner = race[0].status === 'fulfilled' ? race[0].value : null
  const loser = race[1].status === 'rejected' ? race[1].reason : null
  const secondErr = loser instanceof AcademicError ? loser.status : 0
  ok(!!winner && winner.asaId === t3.asaId && secondErr === 409, 'one blank mC Token can only be reserved once (concurrent second reservation → 409)')
  const first = winner!
  ok((await issuances.list(north.id)).length === 3 && !await issuances.findByRequest(north.id, 'c'.repeat(48)), 'the losing reservation left no issuance behind (transaction rolled back)')

  // --- Release: return a reserved token; the request can be approved again ---------
  const released = await issuances.release(first.id, 'advisor@example.edu')
  ok(released.status === 'released' && released.releasedAt !== null && released.releasedBy === 'advisor@example.edu', 'release marks the issuance released and keeps the row')
  ok((await pool.findByAsa(700003))!.status === 'available' && (await pool.findByAsa(700003))!.issuanceId === null, 'the reserved blank mC Token returns to the pool as available')
  ok((await issuances.list(north.id)).length === 3, 'release never deletes the issuance row')
  ok(await issuances.findByRequest(north.id, 'd'.repeat(48)) === null, 'findByRequest ignores a released issuance')
  await rejects(() => issuances.release(first.id, null), 409, 'releasing an already-released issuance → 409')
  const reapproved = await approveBadgeRequest(deps(), { ...body, requestHash: 'd'.repeat(48), sessionAsa: 880003 }, 'advisor@example.edu')
  ok(reapproved.status === 'seal_queued' && reapproved.id !== first.id && reapproved.asaId === 700003, 're-approval after release takes a blank mC Token and writes a new issuance')
  ok((await issuances.findByRequest(north.id, 'd'.repeat(48)))?.id === reapproved.id, 'findByRequest returns the new active issuance, not the released one')
  ok((await issuances.list(north.id)).filter((i) => i.requestHash === 'd'.repeat(48)).length === 2, 'released and new rows coexist for the same request hash')
  ok((await pool.findByAsa(700003))!.status === 'reserved' && (await pool.findByAsa(700003))!.issuanceId === reapproved.id, 'the returned token is reserved for the new issuance')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'd'.repeat(48) }, null), 409, 'a second active approval of the re-approved request → 409')

  // --- Record the seal, with on-chain verification --------------------------------
  const txId = 'A'.repeat(52)
  const matchingGroup = (issuance: typeof rec, id = txId, tweak?: (g: SealGroupOnChain) => void): SealGroupOnChain => {
    const g: SealGroupOnChain = {
      confirmed: true,
      txId: id,
      transactions: [
        { type: 'acfg', from: issuance.issuerAddress, assetId: issuance.asaId, note: JSON.stringify(issuance.note), manager: issuance.issuerAddress, freeze: issuance.issuerAddress, clawback: issuance.issuerAddress, reserve: '' },
        { type: 'axfer', from: issuance.issuerAddress, to: issuance.walletAddress, assetId: issuance.asaId, amount: 1 },
        { type: 'afrz', from: issuance.issuerAddress, target: issuance.walletAddress, assetId: issuance.asaId, frozen: true },
      ],
    }
    if (tweak) tweak(g)
    return g
  }
  const sealedDeps = (g: SealGroupOnChain | Error) => ({
    issuances,
    readSealTx: async () => {
      if (g instanceof Error) throw g
      return g
    },
  })
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec)), rec.id, 'short', null), 400, 'bad transaction id → 400')

  const mismatches: Array<[string, (g: SealGroupOnChain) => void]> = [
    ['not confirmed', (g) => { g.confirmed = false }],
    ['wrong length', (g) => { g.transactions = g.transactions.slice(0, 2) }],
    ['wrong order', (g) => { g.transactions = [g.transactions[1], g.transactions[0], g.transactions[2]] }],
    ['acfg on the wrong ASA', (g) => { g.transactions[0] = { ...g.transactions[0], assetId: 1 } }],
    ['acfg not from the issuer', (g) => { g.transactions[0] = { ...g.transactions[0], from: wallet } }],
    ['acfg with the wrong note', (g) => { g.transactions[0] = { ...g.transactions[0], note: '{}' } }],
    ['acfg with no note', (g) => { g.transactions[0] = { ...g.transactions[0], note: null } }],
    ['acfg manager is not the issuer', (g) => { g.transactions[0] = { ...g.transactions[0], manager: wallet } }],
    ['acfg freeze is not the issuer', (g) => { g.transactions[0] = { ...g.transactions[0], freeze: wallet } }],
    ['acfg clawback is not the issuer', (g) => { g.transactions[0] = { ...g.transactions[0], clawback: wallet } }],
    ['acfg reserve is set', (g) => { g.transactions[0] = { ...g.transactions[0], reserve: wallet } }],
    ['axfer amount is not 1', (g) => { g.transactions[1] = { ...g.transactions[1], amount: 2 } }],
    ['axfer not to the student', (g) => { g.transactions[1] = { ...g.transactions[1], to: stranger } }],
    ['afrz not frozen', (g) => { g.transactions[2] = { ...g.transactions[2], frozen: false } }],
    ['afrz on the wrong student', (g) => { g.transactions[2] = { ...g.transactions[2], target: stranger } }],
  ]
  for (const [label, tweak] of mismatches) {
    await rejects(
      () => recordSealedIssuance(sealedDeps(matchingGroup(rec, txId, tweak)), rec.id, txId, null),
      409,
      `seal mismatch: ${label} → 409`
    )
  }
  ok((await issuances.get(rec.id)).status === 'seal_queued' && (await pool.findByAsa(700001))!.status === 'reserved', 'mismatched seal checks store nothing')
  try {
    await recordSealedIssuance(sealedDeps({ confirmed: false, txId, transactions: [], notFound: true }), rec.id, txId, null)
    ok(false, 'lagging indexer / txId not found → 409', 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && e.message === SEAL_NOT_INDEXED_MESSAGE, 'lagging indexer / txId not found → 409 "not indexed yet, retry shortly"')
  }
  try {
    await recordSealedIssuance(sealedDeps({ confirmed: false, txId, transactions: [] }), rec.id, txId, null)
    ok(false, 'empty group is treated as not indexed → 409', 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && e.message === SEAL_NOT_INDEXED_MESSAGE, 'empty group is treated as not indexed yet, not recorded as unverified')
  }
  ok((await issuances.get(rec.id)).status === 'seal_queued' && (await pool.findByAsa(700001))!.status === 'reserved', 'a not-yet-indexed txId is not recorded')

  const sealed = await recordSealedIssuance(sealedDeps(matchingGroup(rec)), rec.id, txId, 'advisor@example.edu')
  ok(sealed.status === 'sealed' && sealed.sealTxId === txId && sealed.sealedAt !== null && sealed.sealChainVerified === true, 'a matching confirmed group marks the metaBADGE sealed and chain-verified')
  ok((await pool.findByAsa(700001))!.status === 'sealed', 'the pool token is sealed too')
  ok((await recordSealedIssuance(sealedDeps(matchingGroup(rec)), rec.id, txId, null)).status === 'sealed', 'recording the same transaction id again is idempotent')
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec, 'B'.repeat(52))), rec.id, 'B'.repeat(52), null), 409, 'changing a recorded transaction id → 409')
  await rejects(() => issuances.release(rec.id, null), 409, 'releasing a sealed issuance → 409')
  await rejectsWith(
    () => approveBadgeRequest(deps(), body, null),
    409,
    (e) => e.message === alreadyApprovedMessage('sealed') && /sealed/.test(e.message) && /cannot be approved again/.test(e.message) && e.details?.status === 'sealed',
    'duplicate approve of a sealed metaBADGE: plain "Already approved and sealed" 409, status sealed'
  )

  // Unreachable node: still recorded, not chain-verified, with a notice.
  const rec2Tx = 'C'.repeat(52)
  const unverified = await recordSealedIssuance(sealedDeps(new Error('offline')), rec2.id, rec2Tx, null)
  ok(unverified.status === 'sealed' && unverified.sealChainVerified === false && !!unverified.notice, 'unreachable node records the seal as not chain-verified, with a notice')
  ok((await pool.findByAsa(700002))!.status === 'sealed', 'the unreachable-node seal still marks the pool token sealed')
  // A later mismatch returns 409 and is logged; the unverified seal stays sealed, unchanged.
  try {
    await recordSealedIssuance(sealedDeps(matchingGroup(rec2, rec2Tx, (g) => { g.transactions[0] = { ...g.transactions[0], note: '{}' } })), rec2.id, rec2Tx, null)
    ok(false, 'later mismatch on an unverified seal → 409', 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && /does not match/.test(e.message), 'later mismatch on an unverified seal → 409')
  }
  const afterMismatch = await issuances.get(rec2.id)
  ok(afterMismatch.status === 'sealed' && afterMismatch.sealChainVerified === false && afterMismatch.sealTxId === rec2Tx, 'a later mismatch leaves the unverified seal unchanged')
  // A later check with a matching group upgrades the flag.
  const upgraded = await recordSealedIssuance(sealedDeps(matchingGroup(rec2, rec2Tx)), rec2.id, rec2Tx, null)
  ok(upgraded.sealChainVerified === true && upgraded.sealTxId === rec2Tx, 'a later matching check upgrades sealChainVerified')

  // --- Another campus ------------------------------------------------------------
  await rejects(() => approveBadgeRequest(deps(), { ...body, campusId: south.id, courseId: southCourse.id }, null), 409, 'South cannot approve a North-linked student')

  // Archived course: still approvable (courses are archive-only, history kept).
  await catalog.archiveCourse(course.id)
  ok(buildArc69Note({ institutionId: 'nth', courseCode: 'C', courseName: 'N', term: 't', requestHash: reqHash, studentHash, sessionAsa: 1, slo: [] }).bytes <= MAX_BADGE_NOTE_BYTES, 'small note fits')
  ok(chainCalls > 0, 'chain reader is injected')

  // --- MainNet is blocked (interim, TestNet only) ---------------------------------
  ok(isMainnetLike('mainnet') && isMainnetLike('MainNet') && isMainnetLike('mainnet-v1.0') && !isMainnetLike('testnet') && !isMainnetLike('localnet') && !isMainnetLike(''), 'network guard recognises MainNet names')
  await rejects(() => planBlankMints(blankDeps({ network: 'mainnet' }), { campusId: north.id, count: 1 }), 409, 'mint plan on MainNet → 409')
  await rejects(() => recordBlankMcToken(blankDeps({ network: 'mainnet' }), { campusId: north.id, asaId: 700099 }, null), 409, 'record blank mC Token on MainNet → 409')
  await rejects(() => approveBadgeRequest(deps({ network: 'mainnet' }), { ...body, requestHash: 'd'.repeat(48) }, null), 409, 'approve on MainNet → 409')
  try {
    await planBlankMints(blankDeps({ network: 'mainnet' }), { campusId: north.id, count: 1 })
  } catch (e) {
    ok(e instanceof AcademicError && e.message === MAINNET_BLOCKED_MESSAGE && /account recovery/.test(e.message), 'MainNet refusal names account recovery as the blocker')
  }
  await rejects(() => blankMintTxn({ ...bm, network: 'mainnet' }, params), 409, 'blank mint builder refuses MainNet')
  await rejects(() => sealTxns({ ...g, network: 'mainnet' }, params), 409, 'seal txn builder refuses MainNet')
  await rejects(() => issuances.approve({ ...noteArgs, requestHash: 'b'.repeat(48), network: 'mainnet' }), 409, 'seal group builder in approve refuses MainNet')
  ok((await pool.list(north.id)).every((t) => t.network === 'testnet'), 'nothing was recorded for MainNet')

  const mainnetParams: algosdk.SuggestedParams = { ...params, genesisID: 'mainnet-v1.0' }
  const mainnetHashParams: algosdk.SuggestedParams = {
    ...params,
    genesisID: 'testnet-v1.0',
    genesisHash: Buffer.from(MAINNET_GENESIS_HASH_B64, 'base64'),
  }
  ok(isMainnetParams(mainnetParams) && isMainnetParams({ genesisID: 'MainNet-v1.0', genesisHash: params.genesisHash }) && isMainnetParams(mainnetHashParams) && !isMainnetParams(params), 'params guard catches genesis-id starting with mainnet and the MainNet genesis hash')
  await rejects(() => sealTxns(g, mainnetParams), 409, 'sealTxns refuses MainNet genesis-id even when the configured name is testnet')
  await rejects(() => sealTxns(g, mainnetHashParams), 409, 'sealTxns refuses the MainNet genesis hash even when genesis-id says testnet')
  await rejects(() => blankMintTxn(bm, mainnetParams), 409, 'blankMintTxn refuses MainNet genesis-id even when the configured name is testnet')

  // --- MainNet genesis guard runs BEFORE anything is persisted (QA e7bc5802) ------------------
  const byHashOnly: algosdk.SuggestedParams = { ...params, genesisID: '', genesisHash: Buffer.from(MAINNET_GENESIS_HASH_B64, 'base64') }
  const realMainnet: algosdk.SuggestedParams = { ...params, genesisID: 'mainnet-v1.0', genesisHash: Buffer.from(MAINNET_GENESIS_HASH_B64, 'base64') }
  const mainnetVariants: Array<[string, algosdk.SuggestedParams]> = [
    ['MainNet by genesis-id', mainnetParams],
    ['MainNet by genesis hash', byHashOnly],
    ['MainNet hash with a testnet genesis-id', mainnetHashParams],
    ['MainNet id and hash', realMainnet],
  ]
  const s4 = await students.createStudent({ campusId: north.id, studentId: 'S10004' })
  const fourth = algosdk.generateAccount().addr.toString()
  await students.linkStudent(s4.id, { studentHash: '0x' + '4d'.repeat(32), walletAddress: fourth })
  const guardHash = '7'.repeat(48)
  chain.requests.push({ hash: guardHash, requestedAt: 5, approved: false, approvedAt: null, sender: fourth, txId: 'TX5', round: 13 } as never)
  const guardToken = await recordBlankMcToken(blankDeps({ readAsset: async () => goodChain }), { campusId: north.id, asaId: 700060 }, null)
  ok(guardToken.status === 'available', 'guard setup: a fresh available blank mC Token is in the pool')
  const reservedCount = async () => (await pool.list(north.id)).filter((tok) => tok.status === 'reserved').length
  const issuanceCount = () => t.count('badge_issuances')
  const tokenCount = () => t.count('blank_mc_tokens')
  const guardBody = { ...body, requestHash: guardHash, sessionAsa: 880060 }
  for (const [label, p] of mainnetVariants) {
    const beforeIssuances = await issuanceCount()
    const beforeReserved = await reservedCount()
    let fetched = 0
    await rejects(() => approveBadgeRequest(deps({ fetchParams: async () => { fetched++; return p } }), guardBody, null), 409, `approve: ${label} → 409`)
    ok(fetched === 1, `approve: ${label} fetched algod params`)
    ok(await issuanceCount() === beforeIssuances && !await issuances.findByRequest(north.id, guardHash), `approve: ${label} stored no issuance row`)
    ok(await reservedCount() === beforeReserved && (await pool.findByAsa(700060))?.status === 'available', `approve: ${label} reserved no blank mC Token`)
  }
  {
    const beforeIssuances = await issuanceCount()
    await rejects(() => approveBadgeRequest(deps({ fetchParams: async () => { throw new Error('algod down') } }), guardBody, null), 503, 'approve: algod params unreachable → 503 (fail closed)')
    ok(await issuanceCount() === beforeIssuances && (await pool.findByAsa(700060))?.status === 'available', 'approve: unreachable params stored nothing and reserved nothing')
  }
  {
    // algod fully down: params AND chain read fail. Must be 503 (not 404), nothing stored.
    const beforeIssuances = await issuanceCount()
    const beforeReserved = await reservedCount()
    let chainReads = 0
    const down = deps({
      fetchParams: async () => {
        throw new TypeError('fetch failed')
      },
      readChain: async () => {
        chainReads++
        throw new TypeError('fetch failed')
      },
    })
    await rejects(() => approveBadgeRequest(down, guardBody, null), 503, 'approve: algod fully down → 503 (not 404)')
    await rejects(() => approveBadgeRequest(down, { ...guardBody, requestHash: '6'.repeat(48) }, null), 503, 'approve: algod fully down with an unknown hash → 503 too')
    ok(chainReads === 0, 'approve: params are checked before the chain read (no chain read while algod is down)')
    ok((await issuanceCount()) === beforeIssuances && (await reservedCount()) === beforeReserved && (await pool.findByAsa(700060))?.status === 'available', 'approve: algod down stored no issuance and reserved no token')
    await rejects(() => approveBadgeRequest(deps(), { ...guardBody, requestHash: '6'.repeat(48) }, null), 404, 'approve: unknown hash with healthy algod is still 404')
  }
  for (const [label, p] of mainnetVariants) {
    const beforeTokens = await tokenCount()
    let assetReads = 0
    await rejects(
      () => recordBlankMcToken(blankDeps({ fetchParams: async () => p, readAsset: async () => { assetReads++; return goodChain } }), { campusId: north.id, asaId: 700061 }, null),
      409,
      `record blank mC Token: ${label} → 409`
    )
    ok(await tokenCount() === beforeTokens && await pool.findByAsa(700061) === null, `record blank mC Token: ${label} recorded no row`)
    ok(assetReads === 0, `record blank mC Token: ${label} refused before the chain check (never chainVerified)`)
  }
  {
    const beforeTokens = await tokenCount()
    await rejects(
      () => recordBlankMcToken(blankDeps({ fetchParams: async () => { throw new Error('algod down') }, readAsset: async () => goodChain }), { campusId: north.id, asaId: 700061 }, null),
      503,
      'record blank mC Token: algod params unreachable → 503 (fail closed)'
    )
    ok(await tokenCount() === beforeTokens && await pool.findByAsa(700061) === null, 'record blank mC Token: unreachable params recorded no row')
  }
  // Control: the same approve and record succeed on TestNet params, so the guard is what refused them.
  const guardOk = await approveBadgeRequest(deps(), guardBody, null)
  ok(guardOk.status === 'seal_queued' && guardOk.asaId === 700060 && (await pool.findByAsa(700060))?.status === 'reserved', 'control: TestNet params approve the same request and reserve the token')
  const recOk = await recordBlankMcToken(blankDeps({ readAsset: async () => goodChain }), { campusId: north.id, asaId: 700061 }, null)
  ok(recOk.chainVerified === true && recOk.network === 'testnet', 'control: TestNet params record the same ASA chain-verified')

  // --- Real asset reader (injected fetch): reachable 404 is definitive, unreachable is not ---
  type FakeMode = 'ok' | 'asset404' | 'holding404' | 'network' | 'timeout' | '503'
  const fakeFetch = (mode: FakeMode): typeof fetch =>
    (async (input: string | URL | Request) => {
      const url = String(input)
      if (mode === 'network') throw new TypeError('fetch failed')
      if (mode === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      if (mode === '503') return new Response('unavailable', { status: 503 })
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (/\/v2\/assets\/\d+\/transactions/.test(url)) return json({ transactions: [] })
      if (/\/v2\/accounts\/[^/]+\/assets\/\d+$/.test(url)) {
        return mode === 'holding404' ? json({ message: 'account asset info not found' }, 404) : json({ 'asset-holding': { amount: 1 } })
      }
      if (/\/v2\/assets\/\d+$/.test(url)) {
        if (mode === 'asset404') return json({ message: 'asset does not exist' }, 404)
        return json({ params: { creator: issuer, total: 1, decimals: 0, 'default-frozen': false, manager: issuer, freeze: issuer, clawback: issuer } })
      }
      return json({}, 500)
    }) as typeof fetch
  const realReaderDeps = (mode: FakeMode) => blankDeps({ readAsset: (asaId, iss) => chainAssetReader(asaId, iss, fakeFetch(mode)) })
  {
    const before = await tokenCount()
    await rejects(() => recordBlankMcToken(realReaderDeps('asset404'), { campusId: north.id, asaId: 700070 }, null), 409, 'record: reachable algod 404 for the ASA → 409')
    try {
      await recordBlankMcToken(realReaderDeps('asset404'), { campusId: north.id, asaId: 700070 }, null)
    } catch (e) {
      ok(e instanceof AcademicError && e.message === ASA_NOT_FOUND_MESSAGE && /not found on chain/.test(e.message), 'record: 404 message says the ASA was not found on chain')
    }
    ok((await tokenCount()) === before && (await pool.findByAsa(700070)) === null, 'record: reachable 404 stores no blank row')
    await rejects(() => recordBlankMcToken(realReaderDeps('holding404'), { campusId: north.id, asaId: 700071 }, null), 409, 'record: reachable algod 404 for the Treasury holding → 409 (Treasury does not hold it)')
    ok((await tokenCount()) === before && (await pool.findByAsa(700071)) === null, 'record: holding 404 stores no blank row')
  }
  for (const [mode, asaId, label] of [
    ['network', 700072, 'network error'],
    ['timeout', 700073, 'timeout'],
    ['503', 700074, 'algod 5xx'],
  ] as Array<[FakeMode, number, string]>) {
    const rec = await recordBlankMcToken(realReaderDeps(mode), { campusId: north.id, asaId }, null)
    ok(rec.chainVerified === false && !!rec.notice && (await pool.findByAsa(asaId))?.chainVerified === false, `record: unreachable algod (${label}) still records the token as not chain-verified, with a notice`)
  }
  const viaReader = await recordBlankMcToken(realReaderDeps('ok'), { campusId: north.id, asaId: 700075 }, null)
  ok(viaReader.chainVerified === true && !viaReader.notice && viaReader.network === 'testnet', 'record: TestNet success through the real reader is unchanged (chain-verified)')
  // Injected params fetcher: withUnsignedTxns / withBlankMintTxns must 409 and build nothing.
  const queued = await issuances.get(reapproved.id)
  ok(queued.status === 'seal_queued', 're-approved issuance is still seal_queued for the params-fetcher tests')
  await rejects(() => withUnsignedTxns(queued, async () => mainnetParams), 409, 'withUnsignedTxns refuses MainNet genesis-id from an injected fetcher')
  await rejects(() => withUnsignedTxns(queued, async () => mainnetHashParams), 409, 'withUnsignedTxns refuses the MainNet genesis hash from an injected fetcher')
  await rejects(() => withBlankMintTxns(plan, async () => mainnetParams), 409, 'withBlankMintTxns refuses MainNet genesis-id from an injected fetcher')
  try {
    await withUnsignedTxns(queued, async () => mainnetParams)
    ok(false, 'withUnsignedTxns MainNet does not return unsigned txns', 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && e.message === MAINNET_BLOCKED_MESSAGE, 'withUnsignedTxns MainNet refusal builds no transactions and uses the standard message')
  }
  const built = await withUnsignedTxns(queued, async () => params)
  ok('unsignedTxns' in built && Array.isArray(built.unsignedTxns) && built.unsignedTxns.length === 3, 'withUnsignedTxns builds three unsigned txns on TestNet params')

  const envKeys = ['ALGORAND_NETWORK', 'NEXT_PUBLIC_NETWORK', 'NEXT_PUBLIC_ALGORAND_NETWORK'] as const
  const savedEnv: Record<string, string | undefined> = {}
  for (const k of envKeys) savedEnv[k] = process.env[k]
  const setEnv = (vals: Record<string, string | undefined>) => {
    for (const k of envKeys) {
      if (vals[k] === undefined) delete process.env[k]
      else process.env[k] = vals[k] as string
    }
  }
  try {
    setEnv({ ALGORAND_NETWORK: 'testnet', NEXT_PUBLIC_NETWORK: 'mainnet', NEXT_PUBLIC_ALGORAND_NETWORK: 'mainnet' })
    ok(getConfiguredNetwork() === 'testnet', 'ALGORAND_NETWORK (server) is read before NEXT_PUBLIC_ names')
    setEnv({ NEXT_PUBLIC_NETWORK: 'localnet', NEXT_PUBLIC_ALGORAND_NETWORK: 'testnet' })
    ok(getConfiguredNetwork() === 'localnet', 'NEXT_PUBLIC_NETWORK is read before NEXT_PUBLIC_ALGORAND_NETWORK')
    setEnv({ NEXT_PUBLIC_ALGORAND_NETWORK: 'testnet' })
    ok(getConfiguredNetwork() === 'testnet', 'NEXT_PUBLIC_ALGORAND_NETWORK is used when it is the only name set')
    setEnv({ ALGORAND_NETWORK: 'mainnet' })
    ok(getConfiguredNetwork() === 'mainnet' && isMainnetLike(getConfiguredNetwork()), 'ALGORAND_NETWORK=mainnet is read and treated as MainNet (no MainNet config path)')
  } finally {
    setEnv(savedEnv)
  }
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
