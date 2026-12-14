/**
 * Unit checks for off-chain badge requests → seal group (approve checks the mC Token opt-in,
 * then queues the unsigned [axfer with the seal note, afrz] group; a frozen holding switches
 * [0] to the clawback-authority transfer). Algod and the indexer are mocked.
 * No HTTP server, no network, nothing signed or sent.
 *
 *   node --import tsx scripts/admin/check-badge-issuance.ts                 # SQLite
 *   TEST_DB=pglite node --import tsx scripts/admin/check-badge-issuance.ts  # embedded Postgres
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import algosdk from 'algosdk'
import { NextRequest } from 'next/server'
import { AcademicError, AcademicStructureRepo, ACADEMIC_SCHEMA_VERSION, ensureAcademicSchema } from '../../lib/academic-structure'
import { backendLabel, openTestDb, EXPECTED_SCHEMA_VERSION } from './test-db'
import { ensurePostgresSchema } from '../../lib/storage/postgres-schema'
import type { PgSqlDb, SqlParam } from '../../lib/storage/sql-db'
import { StudentRecordsRepo } from '../../lib/student-records'
import {
  BadgeIssuanceRepo,
  LEGACY_SEAL_MESSAGE,
  MAX_BADGE_NOTE_BYTES,
  MC_TOKEN_ASA_ID,
  alreadyApprovedMessage,
  badgeRequestId,
  buildArc69Note,
  buildUnsignedSealGroup,
  truncateArc69Description,
  canonicalJson,
  encodeUnsigned,
  recordSealedIssuance,
  sealTxns,
  SEAL_NOT_INDEXED_MESSAGE,
  type BadgeIssuanceRecord,
  type SealGroupOnChain,
} from '../../lib/badge-issuance'
import { BadgeRequestRepo } from '../../lib/badge-requests'
import {
  STUDENT_NOT_LINKED_MESSAGE,
  STUDENT_PICK_CAMPUS_MESSAGE,
  STUDENT_REQUEST_OPEN_MESSAGE,
  fileStudentBadgeRequest,
  getStudentBadgeRequests,
  type StudentBadgeRequestDeps,
} from '../../lib/student-badge-request-api'
import { MAINNET_BLOCKED_MESSAGE, MAINNET_GENESIS_HASH_B64, isMainnetLike, isMainnetParams } from '../../lib/issuance-network'
import { TREASURY_NOT_CONFIGURED_MESSAGE } from '../../lib/treasury-messages'
import { getConfiguredNetwork } from '../../lib/algorand-network'
import { ASA_NOT_FOUND_MESSAGE, chainHoldingsReader, parseIndexerSealTxn, withUnsignedTxns } from '../../lib/badge-request-server'
import {
  HOLDINGS_UNAVAILABLE_MESSAGE,
  WALLET_NOT_VERIFIED_MESSAGE,
  approveBadgeRequest,
  createBadgeRequest,
  decimalsMessage,
  listBadgeRequests,
  notOptedInMessage,
  treasuryEmptyMessage,
  treasuryRolesMessage,
  verifyBadgeRequestWallet,
  type BadgeRequestDeps,
  type McTokenHolding,
  type McTokenHoldings,
} from '../../lib/badge-request-api'

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
async function rejects(p: () => Promise<unknown> | unknown, status: number, label: string, message?: string | RegExp) {
  try {
    await p()
    ok(false, label, 'did not throw')
  } catch (e) {
    const msgOk =
      message === undefined ||
      (e instanceof AcademicError && (typeof message === 'string' ? e.message === message : message.test(e.message)))
    ok(e instanceof AcademicError && e.status === status && msgOk, label, e instanceof AcademicError ? `${e.status} ${e.message}` : String(e))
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

const ROOT = join(__dirname, '..', '..')
const work = mkdtempSync(join(tmpdir(), 'mc-badges-'))

async function main() {
  console.log(`backend: ${backendLabel()}`)
  const t = await openTestDb(work)
  const db = t.db
  ok(
    (await t.schemaVersion()) === EXPECTED_SCHEMA_VERSION && ACADEMIC_SCHEMA_VERSION === 9,
    `schema is v${EXPECTED_SCHEMA_VERSION} on this backend (SQLite v9, Postgres v11)`
  )
  const tables = await t.tables()
  ok(tables.includes('badge_issuances') && tables.includes('badge_requests'), 'badge_requests and badge_issuances tables exist')
  ok(!tables.includes('blank_mc_tokens'), 'a new database has no blank_mc_tokens pool table')
  const reqCols = await t.columns('badge_requests')
  ok(['walletAddress', 'walletVerifiedAt', 'verifiedBy', 'issuanceId', 'studentRowId', 'requestHash'].every((c) => reqCols.includes(c)), 'badge_requests records the wallet, walletVerifiedAt and verifiedBy', reqCols.join(','))

  // Parity with mC Wallet BadgeID.swift: sorted keys, no slash escaping, sha256 hex, first 48.
  const co = { term: 'Fall 2026', course: 'CS101', slo: 'a/b', institution_id: 'nth', curriculum_id: 'cs', student_hash: '0xabc' }
  ok(canonicalJson(co) === '{"course":"CS101","curriculum_id":"cs","institution_id":"nth","slo":"a/b","student_hash":"0xabc","term":"Fall 2026"}', 'canonical JSON sorts keys and keeps slashes')
  ok(/^[0-9a-f]{48}$/.test(badgeRequestId(co)), 'badge request id is 48 lowercase hex')

  const catalog = new AcademicStructureRepo(db)
  const students = new StudentRecordsRepo(db)
  const issuances = new BadgeIssuanceRepo(db)
  const requests = new BadgeRequestRepo(db)
  ok(!('delete' in issuances) && !('delete' in requests), 'issuance and request stores have no delete method')
  const north = await catalog.createCampus({ name: 'North Campus', code: 'NTH' })
  const south = await catalog.createCampus({ name: 'South Campus', code: 'STH' })
  const dept = await catalog.createDepartment({ campusId: north.id, name: 'Computer Science', code: 'CS' })
  const southDept = await catalog.createDepartment({ campusId: south.id, name: 'Math', code: 'MATH' })
  const course = await catalog.createCourse({ departmentId: dept.id, name: 'Intro to Programming', code: 'CS101', credits: 4 })
  const southCourse = await catalog.createCourse({ departmentId: southDept.id, name: 'Calculus', code: 'MATH1', credits: 3 })

  const issuer = algosdk.generateAccount().addr.toString()
  const wallet = algosdk.generateAccount().addr.toString()
  const walletB = algosdk.generateAccount().addr.toString()
  const stranger = algosdk.generateAccount().addr.toString()
  const studentHash = '0x' + 'ab'.repeat(32)
  const sA = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0001' })
  await students.linkStudent(sA.id, { studentHash, walletAddress: wallet })
  const sB = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0002' })
  await students.linkStudent(sB.id, { studentHash: '0x' + 'cd'.repeat(32), walletAddress: walletB })
  const sUnlinked = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0003' })
  const sSouth = await students.createStudent({ campusId: south.id, studentId: 'DEMO-0004' })
  await students.linkStudent(sSouth.id, { studentHash: '0x' + 'ef'.repeat(32), walletAddress: stranger })

  // --- Mocked chain: mC Token holdings (algod) ---------------------------------------
  const holdingOf = new Map<string, McTokenHolding>()
  const optIn = (addr: string, frozen = false, amount = 0) => holdingOf.set(addr, { optedIn: true, amount: BigInt(amount), frozen })
  optIn(issuer, false, 1000)
  let roles = { freeze: issuer as string | null, clawback: issuer as string | null, decimals: 0 as number | null }
  let holdingReads = 0
  let paramsReads = 0
  const readHoldings = async (q: { assetId: number; issuer: string; student: string }): Promise<McTokenHoldings> => {
    holdingReads++
    const none: McTokenHolding = { optedIn: false, amount: BigInt(0), frozen: false }
    return { ...roles, student: holdingOf.get(q.student) ?? none, treasury: holdingOf.get(q.issuer) ?? none }
  }
  const deps = (over: Partial<BadgeRequestDeps> = {}): BadgeRequestDeps => ({
    catalog,
    students,
    issuances,
    requests,
    issuerForCampus: () => issuer,
    network: 'testnet',
    fetchParams: async () => {
      paramsReads++
      return params
    },
    readHoldings,
    ...over,
  })
  ok(!('readChain' in deps()) && deps().mcTokenAsaId === undefined && MC_TOKEN_ASA_ID === 773957514, 'deps have no badge app chain reader; the mC Token ASA defaults to 773957514')
  for (const f of ['lib/badge-request-api.ts', 'lib/badge-request-server.ts', 'lib/badge-issuance.ts', 'lib/badge-requests.ts']) {
    const src = readFileSync(join(ROOT, f), 'utf8')
    ok(!/777395328|getBadgeAppId|readChainBadgeRequests|blank-mc-tokens/.test(src), `${f} does not use badge app 777395328 or the blank mC Token pool`)
  }

  // --- Record a badge request (campus-verified identity and wallet) -------------------
  const by = 'advisor@example.edu'
  const createBase = { campusId: north.id, studentRowId: sA.id, walletAddress: wallet }
  await rejects(() => createBadgeRequest(deps(), { ...createBase, extra: 1 }, by), 400, 'create: unknown field → 400')
  await rejects(() => createBadgeRequest(deps(), { ...createBase, walletAddress: 'not-an-address' }, by), 400, 'create: invalid wallet → 400')
  await rejects(() => createBadgeRequest(deps(), { ...createBase, walletVerified: 'yes' }, by), 400, 'create: walletVerified must be a boolean → 400')
  await rejects(() => createBadgeRequest(deps(), { ...createBase, requestHash: 'XYZ' }, by), 400, 'create: bad request hash → 400')
  await rejects(() => createBadgeRequest(deps(), { ...createBase, walletAddress: stranger }, by), 409, 'create: a wallet that is not the student linked wallet → 409', /not the wallet linked/)
  await rejects(() => createBadgeRequest(deps(), { ...createBase, studentRowId: sUnlinked.id }, by), 409, 'create: an unlinked student → 409', /Link the student/)
  await rejects(() => createBadgeRequest(deps(), { ...createBase, studentRowId: sSouth.id, walletAddress: stranger }, by), 409, 'create: a student from another campus → 409')
  await rejects(() => createBadgeRequest(deps(), { ...createBase, studentRowId: 99999 }, by), 409, 'create: an unknown student → 409')
  await rejects(() => createBadgeRequest(deps({ network: 'mainnet' }), createBase, by), 409, 'create: MainNet configured → 409', MAINNET_BLOCKED_MESSAGE)
  ok((await requests.list(north.id)).length === 0, 'refused creates store nothing')

  const courseObject = { slo: 'Write programs', curriculum_id: 'cs', institution_id: 'nth', course: 'CS101', term: 'Fall 2026' }
  const reqHash = badgeRequestId({ ...courseObject, student_hash: studentHash })
  await rejects(() => createBadgeRequest(deps(), { ...createBase, courseObject, requestHash: 'a'.repeat(48) }, by), 409, 'create: a request hash that does not match the course object → 409')
  const rA = await createBadgeRequest(deps(), { ...createBase, courseObject, walletVerified: true }, by)
  ok(rA.requestHash === reqHash && rA.hashVerified === true && rA.walletAddress === wallet && rA.studentRowId === sA.id, 'create: course object gives the mC Wallet badge id, hash verified')
  ok(!!rA.walletVerifiedAt && rA.verifiedBy === by && rA.requestedBy === by && rA.issuanceId === null, 'create: walletVerified true records walletVerifiedAt and verifiedBy')
  await rejects(() => createBadgeRequest(deps(), { ...createBase, courseObject }, by), 409, 'create: the same request hash twice on a campus → 409')
  const rA2 = await createBadgeRequest(deps(), createBase, by)
  ok(/^[0-9a-f]{48}$/.test(rA2.requestHash) && rA2.requestHash !== reqHash && rA2.walletVerifiedAt === null && rA2.verifiedBy === null && rA2.hashVerified === false, 'create: without a hash the request gets a random 48-hex id, not verified yet')

  const listed = await listBadgeRequests(deps(), north.id)
  ok(listed.requests.length === 2 && listed.mcTokenAsaId === MC_TOKEN_ASA_ID, 'list shows the campus requests and the mC Token ASA')
  const lA = listed.requests.find((r) => r.requestHash === reqHash)
  ok(!!lA && lA.student?.studentId === 'DEMO-0001' && lA.student.walletMatches === true && lA.student.archived === false && lA.issuance === null, 'list joins the student (wallet still matches) and no issuance yet')
  ok((await listBadgeRequests(deps(), south.id)).requests.length === 0, 'South lists none of the North requests')
  ok(holdingReads === 0 && paramsReads === 0, 'creating and listing requests read no chain')

  // --- Approve: validation and refusals (nothing stored) --------------------------------
  const body = { campusId: north.id, requestHash: reqHash, courseId: course.id, term: 'Fall 2026', sessionAsa: 880001, slo: ['Write programs'] }
  await rejects(() => approveBadgeRequest(deps(), { ...body, extra: 1 }, null), 400, 'approve: unknown body field → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'XYZ' }, null), 400, 'approve: bad request hash → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, sessionAsa: undefined }, null), 400, 'approve: missing sessionAsa → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, sessionAsa: '880001' }, null), 400, 'approve: sessionAsa as a string → 400')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: 'a'.repeat(48) }, null), 404, 'approve: a hash with no off-chain request on this campus → 404', 'No badge request with that hash on this campus')
  await rejects(() => approveBadgeRequest(deps(), { ...body, campusId: south.id, courseId: southCourse.id }, null), 404, 'approve: South cannot approve a North request (404 on South)')
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: rA2.requestHash }, null), 409, 'approve: identity and wallet not verified yet → 409', WALLET_NOT_VERIFIED_MESSAGE)
  await rejects(() => approveBadgeRequest(deps(), { ...body, courseId: southCourse.id }, null), 409, 'approve: course from another campus → 409')
  await rejects(() => approveBadgeRequest(deps({ issuerForCampus: () => null }), body, null), 409, 'approve: no Treasury address configured → 409 with the set-it-in-Campuses message', TREASURY_NOT_CONFIGURED_MESSAGE)
  await rejects(() => approveBadgeRequest(deps(), { ...body, courseObject: { ...courseObject, term: 'Spring 2027' } }, null), 409, 'approve: course object that does not hash to the request → 409')
  await rejects(() => approveBadgeRequest(deps(), { ...body, slo: ['x'.repeat(MAX_BADGE_NOTE_BYTES)] }, null), 400, 'approve: seal note over 1024 bytes → 400', /limit is 1024/)
  await rejects(() => approveBadgeRequest(deps({ network: 'mainnet' }), body, null), 409, 'approve: MainNet configured → 409', MAINNET_BLOCKED_MESSAGE)
  ok(/^MainNet is not supported in this release/.test(MAINNET_BLOCKED_MESSAGE) && /pending next release/.test(MAINNET_BLOCKED_MESSAGE), 'MainNet message: "MainNet is not supported in this release", recovery pending next release')
  ok(holdingReads === 0, 'refusals before the chain check read no holdings')

  const mainnetParams: algosdk.SuggestedParams = { ...params, genesisID: 'mainnet-v1.0' }
  const mainnetHashParams: algosdk.SuggestedParams = { ...params, genesisHash: Buffer.from(MAINNET_GENESIS_HASH_B64, 'base64') }
  const byHashOnly: algosdk.SuggestedParams = { ...params, genesisID: '', genesisHash: Buffer.from(MAINNET_GENESIS_HASH_B64, 'base64') }
  ok(isMainnetParams(mainnetParams) && isMainnetParams(mainnetHashParams) && isMainnetParams(byHashOnly) && !isMainnetParams(params), 'params guard catches the MainNet genesis id and hash')
  ok(isMainnetLike('mainnet') && isMainnetLike('MainNet') && !isMainnetLike('testnet') && !isMainnetLike('localnet'), 'network guard recognises MainNet names')
  const issuanceCount = () => t.count('badge_issuances')
  for (const [label, p] of [['genesis id', mainnetParams], ['genesis hash', mainnetHashParams], ['hash only', byHashOnly]] as Array<[string, algosdk.SuggestedParams]>) {
    const before = await issuanceCount()
    const reads = holdingReads
    await rejects(() => approveBadgeRequest(deps({ fetchParams: async () => p }), body, null), 409, `approve: MainNet ${label} → 409`, MAINNET_BLOCKED_MESSAGE)
    ok((await issuanceCount()) === before && holdingReads === reads, `approve: MainNet ${label} stored nothing and read no holdings`)
  }
  await rejects(() => approveBadgeRequest(deps({ fetchParams: async () => { throw new Error('algod down') } }), body, null), 503, 'approve: algod params unreachable → 503 (fail closed)')

  // Holdings refusals: opt-in, Treasury balance, roles, node down.
  const before = await issuanceCount()
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'approve: student wallet not opted in to mC Token → 409 with the opt-in message', notOptedInMessage(MC_TOKEN_ASA_ID))
  ok(notOptedInMessage() === 'The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again.', 'opt-in message names mC Token and ASA 773957514')
  optIn(wallet)
  holdingOf.set(issuer, { optedIn: true, amount: BigInt(0), frozen: false })
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'approve: Treasury holds 0 mC Token → 409', treasuryEmptyMessage(MC_TOKEN_ASA_ID))
  holdingOf.delete(issuer)
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'approve: Treasury not opted in → 409', treasuryEmptyMessage(MC_TOKEN_ASA_ID))
  optIn(issuer, false, 1000)
  roles = { freeze: stranger, clawback: issuer, decimals: 0 }
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'approve: mC Token freeze account is not the Treasury → 409', treasuryRolesMessage(MC_TOKEN_ASA_ID))
  ok(
    treasuryRolesMessage() ===
      "This Treasury isn't the mC Token (ASA " + MC_TOKEN_ASA_ID + ") freeze and clawback account, so it can sign in and manage campuses but can't seal metaBADGES. Set this campus's Treasury to the account that holds those roles.",
    'approve 409 text names the reason and uses the configured mC Token ASA id'
  )
  roles = { freeze: issuer, clawback: null, decimals: 0 }
  await rejects(() => approveBadgeRequest(deps(), body, null), 409, 'approve: mC Token clawback account is not the Treasury → 409')
  roles = { freeze: issuer, clawback: issuer, decimals: 0 }
  for (const d of [2, 6, null]) {
    roles = { ...roles, decimals: d }
    await rejects(() => approveBadgeRequest(deps(), body, null), 409, `approve: mC Token decimals ${d === null ? 'not reported' : d} → 409, not 0 decimals`, decimalsMessage(MC_TOKEN_ASA_ID))
  }
  roles = { ...roles, decimals: 0 }
  ok((await issuanceCount()) === before && (await requests.get(rA.id)).issuanceId === null, 'decimals refusals store nothing and leave the request unclaimed')
  await rejects(() => approveBadgeRequest(deps({ readHoldings: async () => { throw new TypeError('fetch failed') } }), body, null), 503, 'approve: holdings unreadable (node down) → 503', HOLDINGS_UNAVAILABLE_MESSAGE)
  await rejects(() => approveBadgeRequest(deps({ readHoldings: async () => { throw new AcademicError(409, ASA_NOT_FOUND_MESSAGE) } }), body, null), 409, 'approve: mC Token not found on this network → 409', ASA_NOT_FOUND_MESSAGE)
  ok((await issuanceCount()) === before && (await requests.get(rA.id)).issuanceId === null, 'refused approvals store nothing and leave the request unclaimed')

  // --- First metaBADGE: plain transfer + freeze -----------------------------------------
  const rec = await approveBadgeRequest(deps(), { ...body, courseObject }, by)
  ok(rec.status === 'seal_queued' && rec.hashVerified === true && rec.walletAddress === wallet && rec.issuerAddress === issuer && rec.asaId === MC_TOKEN_ASA_ID, 'approve queues the seal for 1 unit of mC Token 773957514 from the Treasury')
  ok((await requests.get(rA.id)).issuanceId === rec.id, 'approve claims the request row (issuanceId)')
  const np = rec.note.properties
  ok(rec.note.standard === 'arc69' && np.schema === 'metabadge/1' && np.request_id === reqHash && np.institution_id === 'nth' && np.course_id === 'nth:CS101' && np.term === 'Fall 2026', 'seal note: ARC-69 shape, schema, request id, institution, course, term')
  ok(np.session_asa === 880001 && np.student_hash === studentHash && np.slo[0] === 'Write programs' && /^[0-9a-f]{64}$/.test(np.slo_sha256), 'seal note carries session_asa, the student hash and the SLOs')
  ok(Object.keys(np).length === 9 && !JSON.stringify(rec.note).includes('DEMO-0001'), 'seal note has exactly nine properties and no Student ID')
  const g = rec.seal
  ok(g.atomic && g.signed === false && g.transferPath === 'axfer' && g.steps.length === 2 && g.steps.map((x) => x.type).join(',') === 'axfer,afrz', 'first metaBADGE: one unsigned group [axfer, afrz], plain transfer path')
  ok(/opted in to mC Token/.test(g.instruction) && /Interim TestNet only: the Treasury keeps manager, freeze and clawback\./.test(g.instruction), 'instruction: opt-in first; the interim TestNet roles line is kept')
  const txns = sealTxns(g, params)
  const [ax, fz] = txns
  ok(txns.length === 2 && txns.every((x) => x.type !== algosdk.TransactionType.acfg), 'no acfg in the group (ARC-69 on the ASA would be shared by every unit)')
  ok(ax.type === algosdk.TransactionType.axfer && ax.sender.toString() === issuer && ax.assetTransfer?.receiver.toString() === wallet && ax.assetTransfer?.amount === BigInt(1) && ax.assetTransfer?.assetIndex === BigInt(MC_TOKEN_ASA_ID), '[0] axfer: 1 unit of 773957514, Treasury → student')
  ok(!ax.assetTransfer?.assetSender, '[0] first metaBADGE is a plain transfer (no assetSender)')
  ok(Buffer.from(ax.note).toString('utf8') === JSON.stringify(rec.note), '[0] axfer note is the seal JSON')
  ok(fz.type === algosdk.TransactionType.afrz && fz.sender.toString() === issuer && fz.assetFreeze?.frozen === true && fz.assetFreeze?.freezeAccount.toString() === wallet && fz.assetFreeze?.assetIndex === BigInt(MC_TOKEN_ASA_ID), '[1] afrz freezes the student mC Token holding')
  const gid = txns.map((x) => Buffer.from(x.group ?? []).toString('base64'))
  ok(gid[0].length > 0 && gid.every((x) => x === gid[0]), 'both share one group id')
  const enc = encodeUnsigned(txns)
  const dec = enc.map((e) => algosdk.decodeUnsignedTransaction(Buffer.from(e, 'base64')))
  ok(enc.length === 2 && dec.every((d, i) => d.txID() === txns[i].txID()) && Buffer.from(dec[0].note).toString('utf8') === JSON.stringify(rec.note), 'base64 msgpack unsigned txns decode back to the same group, note intact')

  await rejectsWith(
    () => approveBadgeRequest(deps(), body, null),
    409,
    (e) => e.message === alreadyApprovedMessage('seal_queued') && e.details?.status === 'seal_queued' && e.details?.issuanceId === rec.id,
    'duplicate approve of a seal_queued request: plain "Already approved" 409 with issuanceId and status'
  )
  await rejectsWith(
    () => issuances.approve({ campusId: rec.campusId, requestHash: rec.requestHash, studentRowId: rec.studentRowId, courseId: rec.courseId, sessionAsa: rec.sessionAsa, walletAddress: rec.walletAddress, issuerAddress: rec.issuerAddress, term: rec.term, hashVerified: false, note: rec.note, noteJson: JSON.stringify(rec.note), network: 'testnet' }),
    409,
    (e) => e.message === alreadyApprovedMessage('seal_queued'),
    'repo.approve on an active request (no API pre-check) returns the same plain 409'
  )
  await rejects(
    () => issuances.approve({ campusId: north.id, requestHash: 'b'.repeat(48), studentRowId: sA.id, courseId: course.id, sessionAsa: 1, walletAddress: wallet, issuerAddress: issuer, term: 'T', hashVerified: false, note: rec.note, noteJson: '{}', network: 'testnet' }),
    404,
    'repo.approve without an off-chain request row → 404 (nothing stored)'
  )

  // --- Record the seal (indexer mocked) ---------------------------------------------------
  const txId = 'A'.repeat(52)
  const matchingGroup = (iss: BadgeIssuanceRecord, id = txId, tweak?: (gr: SealGroupOnChain) => void): SealGroupOnChain => {
    const clawback = iss.seal.transferPath === 'clawback'
    const gr: SealGroupOnChain = {
      confirmed: true,
      txId: id,
      transactions: [
        { type: 'axfer', from: iss.issuerAddress, to: iss.walletAddress, assetId: iss.asaId, amount: 1, note: JSON.stringify(iss.note), assetSender: clawback ? iss.issuerAddress : null },
        { type: 'afrz', from: iss.issuerAddress, target: iss.walletAddress, assetId: iss.asaId, frozen: true },
      ],
    }
    if (tweak) tweak(gr)
    return gr
  }
  const sealedDeps = (gr: SealGroupOnChain | Error) => ({
    issuances,
    readSealTx: async () => {
      if (gr instanceof Error) throw gr
      return gr
    },
  })
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec)), rec.id, 'short', null), 400, 'bad transaction id → 400')
  const mismatches: Array<[string, (gr: SealGroupOnChain) => void]> = [
    ['not confirmed', (gr) => { gr.confirmed = false }],
    ['three transactions (old acfg shape)', (gr) => { gr.transactions = [{ type: 'acfg', from: issuer, assetId: MC_TOKEN_ASA_ID }, ...gr.transactions] }],
    ['wrong order', (gr) => { gr.transactions = [gr.transactions[1], gr.transactions[0]] }],
    ['axfer of another ASA', (gr) => { gr.transactions[0] = { ...gr.transactions[0], assetId: 1 } }],
    ['axfer not from the issuer', (gr) => { gr.transactions[0] = { ...gr.transactions[0], from: wallet } }],
    ['axfer with the wrong note', (gr) => { gr.transactions[0] = { ...gr.transactions[0], note: '{}' } }],
    ['axfer with no note', (gr) => { gr.transactions[0] = { ...gr.transactions[0], note: null } }],
    ['axfer amount is not 1', (gr) => { gr.transactions[0] = { ...gr.transactions[0], amount: 2 } }],
    ['axfer not to the student', (gr) => { gr.transactions[0] = { ...gr.transactions[0], to: stranger } }],
    ['a clawback transfer where a plain transfer was planned', (gr) => { gr.transactions[0] = { ...gr.transactions[0], assetSender: issuer } }],
    ['afrz not frozen', (gr) => { gr.transactions[1] = { ...gr.transactions[1], frozen: false } }],
    ['afrz on the wrong account', (gr) => { gr.transactions[1] = { ...gr.transactions[1], target: stranger } }],
  ]
  for (const [label, tweak] of mismatches) {
    await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec, txId, tweak)), rec.id, txId, null), 409, `seal mismatch: ${label} → 409`)
  }
  await rejects(() => recordSealedIssuance(sealedDeps({ confirmed: false, txId, transactions: [], notFound: true }), rec.id, txId, null), 409, 'lagging indexer / txId not found → 409 "not indexed yet"', SEAL_NOT_INDEXED_MESSAGE)
  await rejects(() => recordSealedIssuance(sealedDeps({ confirmed: false, txId, transactions: [] }), rec.id, txId, null), 409, 'empty indexer group is treated as not indexed yet, not recorded as unverified', SEAL_NOT_INDEXED_MESSAGE)
  ok((await issuances.get(rec.id)).status === 'seal_queued', 'mismatched or unindexed seals store nothing')
  const sealed = await recordSealedIssuance(sealedDeps(matchingGroup(rec)), rec.id, txId, by)
  ok(sealed.status === 'sealed' && sealed.sealTxId === txId && sealed.sealChainVerified === true, 'a matching confirmed group marks the metaBADGE sealed and chain-verified')
  ok(
    Number((await db.all<{ io: number }>(`SELECT "isOpen" AS io FROM badge_requests WHERE campusId = ? AND requestHash = ?`, [sealed.campusId, sealed.requestHash]))[0].io) === 0,
    'open flag: a sealed metaBADGE closes its request'
  )
  ok((await recordSealedIssuance(sealedDeps(matchingGroup(rec)), rec.id, txId, null)).status === 'sealed', 'recording the same transaction id again is idempotent')
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec, 'B'.repeat(52))), rec.id, 'B'.repeat(52), null), 409, 'changing a recorded transaction id → 409')
  await rejects(() => issuances.release(rec.id, null), 409, 'releasing a sealed issuance → 409 "A sealed metaBADGE cannot be released"', 'A sealed metaBADGE cannot be released')
  await rejectsWith(
    () => approveBadgeRequest(deps(), body, null),
    409,
    (e) => e.message === alreadyApprovedMessage('sealed') && /cannot be approved again/.test(e.message) && e.details?.status === 'sealed',
    'duplicate approve of a sealed metaBADGE: "Already approved and sealed" 409'
  )

  // --- Second metaBADGE for the same student: frozen holding → clawback-authority transfer ----
  holdingOf.set(wallet, { optedIn: true, amount: BigInt(1), frozen: true })
  const rA3 = await createBadgeRequest(deps(), { ...createBase, walletVerified: true }, by)
  const rec2 = await approveBadgeRequest(deps(), { ...body, requestHash: rA3.requestHash, sessionAsa: 880002 }, by)
  ok(rec2.seal.transferPath === 'clawback' && rec2.seal.steps.length === 2 && rec2.seal.steps.map((x) => x.type).join(',') === 'axfer,afrz', 'later metaBADGE: frozen holding detected → clawback path, still [axfer, afrz]')
  const step0 = rec2.seal.steps[0]
  ok(step0.type === 'axfer' && step0.path === 'clawback' && step0.assetSender === issuer && step0.from === issuer && step0.to === wallet, '[0] clawback transfer: sender = Treasury (clawback), assetSender = Treasury, receiver = student')
  ok(/clawback account/.test(rec2.seal.instruction) && /frozen holding/.test(rec2.seal.instruction), 'instruction explains the clawback-authority transfer')
  const [cx, cf] = sealTxns(rec2.seal, params)
  ok(cx.type === algosdk.TransactionType.axfer && cx.sender.toString() === issuer && cx.assetTransfer?.assetSender?.toString() === issuer && cx.assetTransfer?.receiver.toString() === wallet && cx.assetTransfer?.amount === BigInt(1), 'algosdk [0]: axfer with assetSender = Treasury (clawback), 1 unit to the student')
  ok(Buffer.from(cx.note).toString('utf8') === JSON.stringify(rec2.note) && cf.type === algosdk.TransactionType.afrz && cf.assetFreeze?.frozen === true, 'algosdk: seal note on the clawback transfer; [1] afrz keeps the holding frozen')
  const cdec = algosdk.decodeUnsignedTransaction(algosdk.encodeUnsignedTransaction(cx))
  ok(cdec.assetTransfer?.assetSender?.toString() === issuer, 'encoded clawback transfer keeps assetSender after decode')
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec2, 'C'.repeat(52), (gr) => { gr.transactions[0] = { ...gr.transactions[0], assetSender: null } })), rec2.id, 'C'.repeat(52), null), 409, 'seal mismatch: a plain transfer where the clawback transfer was planned → 409')
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(rec2, 'C'.repeat(52), (gr) => { gr.transactions[0] = { ...gr.transactions[0], assetSender: stranger } })), rec2.id, 'C'.repeat(52), null), 409, 'seal mismatch: clawback transfer that takes the unit from another account → 409')
  const sealed2 = await recordSealedIssuance(sealedDeps(matchingGroup(rec2, 'C'.repeat(52))), rec2.id, 'C'.repeat(52), by)
  ok(sealed2.status === 'sealed' && sealed2.sealChainVerified === true, 'later metaBADGE seals with the matching clawback group')

  // --- Auto-switch without a frozen holding yet: another active issuance for the same wallet ----
  optIn(walletB) // not frozen on chain
  const rB1 = await createBadgeRequest(deps(), { campusId: north.id, studentRowId: sB.id, walletAddress: walletB, walletVerified: true }, by)
  const rB2 = await createBadgeRequest(deps(), { campusId: north.id, studentRowId: sB.id, walletAddress: walletB }, by)
  const vB2 = await verifyBadgeRequestWallet(deps(), { campusId: north.id, requestHash: rB2.requestHash }, 'registrar@example.edu')
  ok(!!vB2.walletVerifiedAt && vB2.verifiedBy === 'registrar@example.edu', 'verify records walletVerifiedAt and verifiedBy')
  const vB2again = await verifyBadgeRequestWallet(deps(), { campusId: north.id, requestHash: rB2.requestHash }, 'someone@example.edu')
  ok(vB2again.walletVerifiedAt === vB2.walletVerifiedAt && vB2again.verifiedBy === 'registrar@example.edu', 'verify is idempotent (first verification kept)')
  await rejects(() => verifyBadgeRequestWallet(deps(), { campusId: north.id, requestHash: 'e'.repeat(48) }, by), 404, 'verify: unknown request → 404')
  await rejects(() => verifyBadgeRequestWallet(deps({ network: 'mainnet' }), { campusId: north.id, requestHash: rB2.requestHash }, by), 409, 'verify: MainNet configured → 409 (same block as create and approve)', MAINNET_BLOCKED_MESSAGE)
  ok((await requests.get(rB2.id)).walletVerifiedAt === vB2.walletVerifiedAt, 'verify on MainNet stores nothing')
  const b1 = await approveBadgeRequest(deps(), { ...body, requestHash: rB1.requestHash }, by)
  const b2 = await approveBadgeRequest(deps(), { ...body, requestHash: rB2.requestHash, sessionAsa: 880003 }, by)
  ok(b1.seal.transferPath === 'axfer' && b2.seal.transferPath === 'clawback', 'two pending badges for one student: the first is a plain transfer, the second uses the clawback path (safe in either signing order once the first freezes)')

  // --- Release: set aside an unsigned group; the request can be approved again -------------
  const released = await issuances.release(b2.id, by)
  ok(released.status === 'released' && released.releasedBy === by && (await requests.get(rB2.id)).issuanceId === null, 'release marks the issuance released and frees the request')
  await rejects(() => issuances.release(b2.id, null), 409, 'releasing twice → 409')
  const b2again = await approveBadgeRequest(deps(), { ...body, requestHash: rB2.requestHash, sessionAsa: 880003 }, by)
  ok(b2again.id !== b2.id && b2again.status === 'seal_queued' && (await requests.get(rB2.id)).issuanceId === b2again.id, 're-approval after release writes a new issuance and claims the request again')
  ok((await issuances.list(north.id)).filter((i) => i.requestHash === rB2.requestHash).length === 2, 'released and new rows coexist (nothing deleted)')

  // Unreachable indexer: recorded, not chain-verified, with a notice; a later match upgrades it.
  const unverified = await recordSealedIssuance(sealedDeps(new Error('offline')), b1.id, 'D'.repeat(52), null)
  ok(unverified.status === 'sealed' && unverified.sealChainVerified === false && !!unverified.notice, 'unreachable indexer records the seal as not chain-verified, with a notice')
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(b1, 'D'.repeat(52), (gr) => { gr.transactions[0] = { ...gr.transactions[0], note: '{}' } })), b1.id, 'D'.repeat(52), null), 409, 'a later mismatch on an unverified seal → 409')
  ok((await issuances.get(b1.id)).sealChainVerified === false, 'a later mismatch leaves the unverified seal unchanged')
  ok((await recordSealedIssuance(sealedDeps(matchingGroup(b1, 'D'.repeat(52))), b1.id, 'D'.repeat(52), null)).sealChainVerified === true, 'a later matching check upgrades sealChainVerified')

  // --- A student whose linked wallet changed or who was archived cannot be approved -----------
  const rA4 = await createBadgeRequest(deps(), { ...createBase, walletVerified: true }, by)
  await students.archiveStudent(sA.id)
  await rejects(() => approveBadgeRequest(deps(), { ...body, requestHash: rA4.requestHash }, null), 409, 'approve: archived student → 409')
  const listedArchived = (await listBadgeRequests(deps(), north.id)).requests.find((r) => r.requestHash === rA4.requestHash)
  ok(listedArchived?.student?.archived === true, 'list shows the student as archived')
  await students.unarchiveStudent(sA.id)

  // --- Unsigned txns for the dashboard / iOS ---------------------------------------------------
  const queued = await issuances.get(b2again.id)
  await rejects(() => withUnsignedTxns(queued, async () => mainnetParams), 409, 'withUnsignedTxns refuses a MainNet genesis id', MAINNET_BLOCKED_MESSAGE)
  await rejects(() => withUnsignedTxns(queued, async () => mainnetHashParams), 409, 'withUnsignedTxns refuses the MainNet genesis hash')
  const built = await withUnsignedTxns(queued, async () => params)
  ok('unsignedTxns' in built && Array.isArray(built.unsignedTxns) && built.unsignedTxns.length === 2, 'withUnsignedTxns builds two unsigned txns on TestNet params')
  const down = await withUnsignedTxns(queued, async () => { throw new Error('algod down') })
  ok('unsignedTxns' in down && down.unsignedTxns === null && 'notice' in down && !!down.notice, 'withUnsignedTxns with algod down: no txns, a generic notice')
  await rejects(() => buildUnsignedSealGroup({ issuer, student: wallet, assetId: MC_TOKEN_ASA_ID, noteJson: '{}', network: 'mainnet' }), 409, 'seal group builder refuses MainNet')
  await rejects(() => sealTxns(queued.seal, mainnetParams), 409, 'sealTxns refuses MainNet params')

  // --- Issuance queued in the earlier (acfg) format: release only --------------------------------
  const legacySeal = JSON.stringify({ atomic: true, network: 'testnet', signed: false, steps: [
    { index: 0, type: 'acfg', from: issuer, assetId: 700001, manager: issuer, freeze: issuer, clawback: issuer, reserve: '', noteJson: '{}', noteBytes: 2 },
    { index: 1, type: 'axfer', from: issuer, to: walletB, assetId: 700001, amount: 1 },
    { index: 2, type: 'afrz', from: issuer, target: walletB, assetId: 700001, frozen: true },
  ], instruction: 'old' })
  const legacyId = await db.insert(
    `INSERT INTO badge_issuances (campusId, requestHash, studentRowId, courseId, sessionAsa, walletAddress, issuerAddress, term, hashVerified, status, noteJson, asaId, sealJson, network, approvedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'seal_queued', ?, ?, ?, 'testnet', ?)`,
    [north.id, '9'.repeat(48), sB.id, course.id, 1, walletB, issuer, 'Fall 2026', JSON.stringify(rec.note), 700001, legacySeal, new Date().toISOString()]
  )
  const legacy = await issuances.get(legacyId)
  const legacyView = await withUnsignedTxns(legacy, async () => params)
  ok('unsignedTxns' in legacyView && legacyView.unsignedTxns === null && 'notice' in legacyView && legacyView.notice === LEGACY_SEAL_MESSAGE, 'an earlier-format issuance builds no txns and says to release it')
  await rejects(() => recordSealedIssuance(sealedDeps(matchingGroup(legacy)), legacyId, 'E'.repeat(52), null), 409, 'an earlier-format issuance cannot be recorded as sealed', LEGACY_SEAL_MESSAGE)
  ok((await issuances.release(legacyId, by)).status === 'released', 'an earlier-format issuance can be released')

  // --- Real holdings reader (fetch mocked; reachable 404 is definitive, unreachable is not) ------
  type Mode = 'ok' | 'frozen' | 'studentMissing' | 'asset404' | '503' | 'network' | 'emptyDecimals' | 'stringDecimals'
  const fakeFetch = (mode: Mode): typeof fetch =>
    (async (input: string | URL | Request) => {
      const url = String(input)
      if (mode === 'network') throw new TypeError('fetch failed')
      if (mode === '503') return new Response('unavailable', { status: 503 })
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
      const acct = url.match(/\/v2\/accounts\/([^/]+)\/assets\/(\d+)$/)
      if (acct) {
        const who = decodeURIComponent(acct[1])
        if (who === wallet && mode === 'studentMissing') return json({ message: 'account asset info not found' }, 404)
        return json({ round: 1, 'asset-holding': { amount: who === issuer ? 500 : 1, 'asset-id': Number(acct[2]), 'is-frozen': who === wallet && mode === 'frozen' } })
      }
      if (/\/v2\/assets\/\d+$/.test(url)) {
        if (mode === 'asset404') return json({ message: 'asset does not exist' }, 404)
        if (mode === 'emptyDecimals') return json({ index: MC_TOKEN_ASA_ID, params: { creator: issuer, manager: issuer, freeze: issuer, clawback: issuer, total: 10_000_000, decimals: '' } })
        if (mode === 'stringDecimals') return json({ index: MC_TOKEN_ASA_ID, params: { creator: issuer, manager: issuer, freeze: issuer, clawback: issuer, total: 10_000_000, decimals: '0' } })
        return json({ index: MC_TOKEN_ASA_ID, params: { creator: issuer, manager: issuer, freeze: issuer, clawback: issuer, total: 10_000_000, decimals: 0 } })
      }
      return json({}, 500)
    }) as typeof fetch
  const h = await chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch('ok'))
  ok(h.decimals === 0, 'reader: asset decimals read from the asset params')
  ok(h.freeze === issuer && h.clawback === issuer && h.student.optedIn && !h.student.frozen && h.treasury.optedIn && BigInt(h.treasury.amount) === BigInt(500), 'reader: roles, student opted in and not frozen, Treasury balance')
  ok((await chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch('emptyDecimals'))).decimals === null, 'reader: decimals "" is not read as 0 (reported as not known, so approve refuses)')
  ok((await chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch('stringDecimals'))).decimals === null, 'reader: decimals given as a string is not accepted')
  ok((await chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch('frozen'))).student.frozen === true, 'reader: is-frozen → frozen holding')
  ok((await chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch('studentMissing'))).student.optedIn === false, 'reader: reachable 404 for the student holding → not opted in')
  await rejects(() => chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch('asset404')), 409, 'reader: reachable 404 for the asset → 409', ASA_NOT_FOUND_MESSAGE)
  for (const mode of ['503', 'network'] as Mode[]) {
    try {
      await chainHoldingsReader(MC_TOKEN_ASA_ID, issuer, wallet, fakeFetch(mode))
      ok(false, `reader: ${mode} throws a plain error`, 'did not throw')
    } catch (e) {
      ok(!(e instanceof AcademicError), `reader: ${mode} throws a plain error (approve turns it into 503)`)
    }
  }
  {
    const rA5 = await createBadgeRequest(deps(), { ...createBase, walletVerified: true }, by)
    const viaReader = (mode: Mode) => deps({ readHoldings: (q) => chainHoldingsReader(q.assetId, q.issuer, q.student, fakeFetch(mode)) })
    const n = await issuanceCount()
    await rejects(() => approveBadgeRequest(viaReader('studentMissing'), { ...body, requestHash: rA5.requestHash }, null), 409, 'approve through the reader: student not opted in → 409', notOptedInMessage())
    await rejects(() => approveBadgeRequest(viaReader('503'), { ...body, requestHash: rA5.requestHash }, null), 503, 'approve through the reader: algod 5xx → 503')
    ok((await issuanceCount()) === n, 'approve through the reader: refusals stored nothing')
    const viaFrozen = await approveBadgeRequest(viaReader('frozen'), { ...body, requestHash: rA5.requestHash }, null)
    ok(viaFrozen.seal.transferPath === 'clawback', 'approve through the reader: a frozen holding switches to the clawback path')
  }

  // Indexer parsing: the asset-transfer `sender` is the clawback source.
  const parsed = parseIndexerSealTxn({ 'tx-type': 'axfer', sender: issuer, note: Buffer.from('{"a":1}').toString('base64'), 'asset-transfer-transaction': { 'asset-id': MC_TOKEN_ASA_ID, amount: 1, receiver: wallet, sender: issuer } })
  ok(parsed.type === 'axfer' && parsed.assetSender === issuer && parsed.to === wallet && parsed.note === '{"a":1}' && parsed.assetId === MC_TOKEN_ASA_ID, 'indexer parse: clawback source, receiver, note, asset')
  const parsedPlain = parseIndexerSealTxn({ 'tx-type': 'axfer', sender: issuer, 'asset-transfer-transaction': { 'asset-id': MC_TOKEN_ASA_ID, amount: 1, receiver: wallet } })
  ok(parsedPlain.assetSender === null, 'indexer parse: a plain transfer has no clawback source')

  ok(buildArc69Note({ institutionId: 'nth', courseCode: 'C', courseName: 'N', term: 't', requestHash: reqHash, studentHash, sessionAsa: 1, slo: [] }).bytes <= MAX_BADGE_NOTE_BYTES, 'a small note fits')

  // --- ARC-69 description cut: 200 UTF-16 units, never splitting a surrogate pair (matches iOS Arc69Note) ---
  {
    // Unpaired high or low surrogate, in the raw string or in its JSON.stringify form (escaped \udXXX).
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const escapedLoneSurrogate = /\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<!\\u[dD][89abAB][0-9a-fA-F]{2})\\u[dD][c-fC-F][0-9a-fA-F]{2}/
    const noteDescription = (courseName: string) => {
      const r = buildArc69Note({ institutionId: 'nth', courseCode: 'CS 101', courseName, term: 't', requestHash: reqHash, studentHash, sessionAsa: 1, slo: [] })
      const parsed = JSON.parse(r.json) as { description: string }
      return { d: parsed.description, json: r.json }
    }
    // "metaBADGE: CS 101 " is 18 UTF-16 units.
    ok(("metaBADGE: CS 101 ").length === 18, 'description cut: the fixed prefix is 18 UTF-16 units')

    // Plain ASCII at exactly 200: kept whole.
    {
      const { d, json } = noteDescription('y'.repeat(182))
      ok(d.length === 200 && d === 'metaBADGE: CS 101 ' + 'y'.repeat(182), 'description cut: ASCII at exactly 200 UTF-16 units is kept whole', String(d.length))
      ok(!loneSurrogate.test(d) && !loneSurrogate.test(json) && !escapedLoneSurrogate.test(json), 'description cut: ASCII at 200 has no lone surrogate')
    }
    // Plain ASCII over 200: cut at 200.
    {
      const { d } = noteDescription('x'.repeat(250))
      ok(d.length === 200 && d === 'metaBADGE: CS 101 ' + 'x'.repeat(182) && !d.endsWith('...'), 'description cut: ASCII over 200 is cut at 200, no ellipsis', String(d.length))
    }
    // Emoji U+1F393 (🎓, 2 UTF-16 units) straddling the 200 boundary: dropped whole, 199 units.
    {
      const { d, json } = noteDescription('x'.repeat(181) + '🎓')
      ok(('metaBADGE: CS 101 ' + 'x'.repeat(181) + '🎓').length === 201, 'description cut: the straddling emoji case is 201 UTF-16 units uncut')
      ok(d.length === 199 && d === 'metaBADGE: CS 101 ' + 'x'.repeat(181) && !d.includes('🎓'), 'description cut: an emoji straddling 200 is dropped whole (199 UTF-16 units)', String(d.length))
      ok(!loneSurrogate.test(d) && !loneSurrogate.test(json) && !escapedLoneSurrogate.test(json), 'description cut: emoji straddling 200 leaves no lone surrogate')
    }
    // Emoji ending exactly at 200: the pair fits and is kept.
    {
      const { d, json } = noteDescription('x'.repeat(180) + '🎓')
      ok(d.length === 200 && d.endsWith('🎓') && !loneSurrogate.test(json), 'description cut: an emoji ending exactly at 200 is kept', String(d.length))
    }
    // Combining sequence "e" + U+0301 (é, 2 UTF-16 units, both BMP) straddling 200.
    // The cut is by UTF-16 units, not grapheme clusters, so the base "e" is kept and the combining mark dropped.
    {
      const { d, json } = noteDescription('z'.repeat(181) + 'e\u0301')
      ok(d.length === 200 && d === 'metaBADGE: CS 101 ' + 'z'.repeat(181) + 'e', 'description cut: a combining e + U+0301 straddling 200 keeps the base, drops the mark (200 UTF-16 units, like iOS)', String(d.length))
      ok(!loneSurrogate.test(d) && !loneSurrogate.test(json) && !escapedLoneSurrogate.test(json), 'description cut: combining sequence straddling 200 leaves no lone surrogate')
    }
    // Combining sequence ending exactly at 200: kept whole.
    {
      const { d } = noteDescription('z'.repeat(180) + 'e\u0301')
      ok(d.length === 200 && d.endsWith('e\u0301'), 'description cut: a combining e + U+0301 ending exactly at 200 is kept', String(d.length))
    }
    // Direct helper: a lone high surrogate already in the input (shorter than 200) is not rewritten.
    ok(truncateArc69Description('short') === 'short', 'description cut: short input is unchanged')
  }

  // --- SQLite migration v4 → v5 keeps existing rows ---------------------------------------------
  if (t.raw) {
    const Database = (await import('better-sqlite3')).default
    const old = new Database(join(work, 'v4.db'))
    ensureAcademicSchema(old)
    old.exec(`DROP TABLE badge_requests`)
    old.exec(`CREATE TABLE blank_mc_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, campusId INTEGER NOT NULL, asaId INTEGER NOT NULL, issuerAddress TEXT NOT NULL, status TEXT NOT NULL, issuanceId INTEGER, chainVerified INTEGER NOT NULL DEFAULT 0, network TEXT NOT NULL, recordedAt TEXT NOT NULL, recordedBy TEXT)`)
    old.exec(`CREATE UNIQUE INDEX ux_badge_issuances_asa ON badge_issuances(asaId) WHERE status != 'released'`)
    old.exec(`INSERT INTO campuses (name, code, createdAt, updatedAt) VALUES ('Old', 'OLD', 'now', 'now')`)
    old.exec(`INSERT INTO departments (campusId, name, code, createdAt, updatedAt) VALUES (1, 'D', 'D', 'now', 'now')`)
    old.exec(`INSERT INTO courses (departmentId, name, code, createdAt, updatedAt) VALUES (1, 'K', 'K', 'now', 'now')`)
    old.exec(`INSERT INTO students (campusId, studentId, source, createdAt, updatedAt) VALUES (1, 'DEMO-0009', 'single', 'now', 'now')`)
    old.prepare(`INSERT INTO blank_mc_tokens (campusId, asaId, issuerAddress, status, network, recordedAt) VALUES (1, 700001, ?, 'reserved', 'testnet', 'now')`).run(issuer)
    old.prepare(`INSERT INTO badge_issuances (campusId, requestHash, studentRowId, courseId, sessionAsa, walletAddress, issuerAddress, term, status, noteJson, asaId, sealJson, network, approvedAt) VALUES (1, ?, 1, 1, 1, ?, ?, 'T', 'sealed', '{}', 700001, ?, 'testnet', 'now')`).run('8'.repeat(48), wallet, issuer, legacySeal)
    old.pragma('user_version = 4')
    ensureAcademicSchema(old)
    const idx = (old.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map((r) => r.name)
    const oldTables = (old.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name)
    ok(Number(old.pragma('user_version', { simple: true })) === 9, 'SQLite migration: user_version 4 → 9')
    ok(!idx.includes('ux_badge_issuances_asa') && idx.includes('ux_badge_issuances_campus_request') && oldTables.includes('badge_requests'), 'SQLite migration: per-ASA unique dropped, badge_requests added, request unique kept')
    ok((old.prepare(`SELECT COUNT(*) AS n FROM badge_issuances`).get() as { n: number }).n === 1 && (old.prepare(`SELECT COUNT(*) AS n FROM blank_mc_tokens`).get() as { n: number }).n === 1, 'SQLite migration: existing issuance and old pool rows are kept untouched')
    ensureAcademicSchema(old)
    ok(Number(old.pragma('user_version', { simple: true })) === 9, 'SQLite migration is idempotent')
    old.close()
  }

  // --- Student portal: off-chain requests filed by the student -----------------------------
  {
    const sdeps = (over: Partial<StudentBadgeRequestDeps> = {}): StudentBadgeRequestDeps => ({
      catalog, students, requests, issuances, network: 'testnet', readOptIn: async () => false, fetchParams: async () => ({ genesisID: 'testnet-v1.0' }), ...over,
    })
    const walletS = algosdk.generateAccount().addr.toString()
    const sS = await students.createStudent({ campusId: south.id, studentId: 'DEMO-0005' })
    await students.linkStudent(sS.id, { studentHash: '0x' + '12'.repeat(32), walletAddress: walletS })

    const before = await getStudentBadgeRequests(sdeps(), walletS)
    ok(before.linked && before.campuses.length === 1 && before.campuses[0].campusId === south.id && before.requests.length === 0 && before.optedIn === false && before.mcTokenAsaId === MC_TOKEN_ASA_ID, 'student portal: linked wallet, no requests yet, not opted in to mC Token')
    const unlinked = await getStudentBadgeRequests(sdeps(), algosdk.generateAccount().addr.toString())
    ok(!unlinked.linked && unlinked.campuses.length === 0, 'student portal: a wallet not linked to a student is reported as not linked')
    ok((await getStudentBadgeRequests(sdeps({ readOptIn: async () => { throw new Error('algod down') } }), walletS)).optedIn === null, 'student portal: opt-in unknown (null) when algod cannot be read')
    await rejects(() => getStudentBadgeRequests(sdeps(), 'not-an-address'), 400, 'student portal: bad wallet → 400')

    await rejects(() => fileStudentBadgeRequest(sdeps({ network: 'mainnet' }), { walletAddress: walletS }), 409, 'student portal: filing on MainNet → 409', MAINNET_BLOCKED_MESSAGE)
    const unlinkedWallet = algosdk.generateAccount().addr.toString()
    await rejects(() => fileStudentBadgeRequest(sdeps(), { walletAddress: unlinkedWallet }), 404, 'student portal: wallet not linked to a student → 404', STUDENT_NOT_LINKED_MESSAGE)
    await rejects(() => fileStudentBadgeRequest(sdeps(), { walletAddress: walletS, walletVerified: true }), 400, 'student portal: cannot send walletVerified → 400')

    const filed = await fileStudentBadgeRequest(sdeps(), { walletAddress: walletS })
    const stored = await requests.get(filed.id)
    ok(filed.stage === 'pending_verification' && filed.filedBy === 'student' && stored.walletVerifiedAt === null && stored.requestedBy === null && stored.campusId === south.id && stored.studentRowId === sS.id, 'student portal: request filed off chain, unverified (pending campus verification)')
    const adminList = await listBadgeRequests(deps(), south.id)
    ok(adminList.requests.some((r) => r.requestHash === filed.requestHash && r.walletAddress === walletS && r.walletVerifiedAt === null), 'student portal: the filed request is in the admin queue exactly as the admin list reads it')
    await rejects(() => fileStudentBadgeRequest(sdeps(), { walletAddress: walletS }), 409, 'student portal: a second request while one is open → 409', STUDENT_REQUEST_OPEN_MESSAGE)
    await rejects(() => approveBadgeRequest(deps(), { campusId: south.id, requestHash: filed.requestHash, courseId: southCourse.id, term: 'T', sessionAsa: 7 }, by), 409, 'student portal: a student-filed request cannot be approved before campus verification → 409', WALLET_NOT_VERIFIED_MESSAGE)

    await verifyBadgeRequestWallet(deps(), { campusId: south.id, requestHash: filed.requestHash }, by)
    const afterVerify = await getStudentBadgeRequests(sdeps(), walletS)
    ok(afterVerify.requests.length === 1 && afterVerify.requests[0].stage === 'awaiting_approval', 'student portal: after campus verification the request is awaiting approval')

    // Same wallet linked on a second campus: the student picks the campus.
    const sS2 = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0006' })
    await students.linkStudent(sS2.id, { studentHash: '0x' + '34'.repeat(32), walletAddress: walletS })
    ok((await getStudentBadgeRequests(sdeps(), walletS)).campuses.length === 2, 'student portal: a wallet linked on two campuses lists both')
    await rejects(() => fileStudentBadgeRequest(sdeps(), { walletAddress: walletS }), 409, 'student portal: linked on two campuses, no campusId → 409 pick a campus', STUDENT_PICK_CAMPUS_MESSAGE)
    const filedNorth = await fileStudentBadgeRequest(sdeps(), { walletAddress: walletS, campusId: north.id })
    ok(filedNorth.campusId === north.id && filedNorth.stage === 'pending_verification', 'student portal: with campusId the request is filed on that campus')
  }

  // --- Student portal: wallet proof on the route (GET and POST) and per-wallet / per-IP limits -----
  {
    const { GET: studentGET, POST: studentPOST } = await import('../../app/api/student/badge-requests/route')
    const { WALLET_PROOF_REQUIRED_MESSAGE, WALLET_PROOF_MISMATCH_MESSAGE } = await import('../../lib/student-request-messages')
    const { GET: challengeGET, POST: challengePOST } = await import('../../app/api/auth/challenge/route')
    const call = async (handler: (r: NextRequest) => Promise<Response>, method: 'GET' | 'POST', path: string, token?: string, body?: unknown) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (token) headers.authorization = `Bearer ${token}`
      const req = new NextRequest(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      const res = await handler(req)
      return { status: res.status, body: (await res.json().catch(() => null)) as any }
    }
    const acctS = algosdk.generateAccount()
    const other = algosdk.generateAccount()
    // Throwaway keys, generated in memory only and never written anywhere.
    const challengeToken = async (acct: algosdk.Account) => {
      const start = await call(challengeGET as any, 'GET', '/api/auth/challenge')
      const signature = Buffer.from(algosdk.signBytes(new TextEncoder().encode(start.body.message), acct.sk)).toString('base64')
      const done = await call(challengePOST, 'POST', '/api/auth/challenge', undefined, { address: acct.addr.toString(), nonce: start.body.nonce, signature })
      return { token: done.body?.token as string | undefined, status: done.status, nonce: start.body.nonce as string, signature }
    }
    const walletA = acctS.addr.toString()
    const getPath = `/api/student/badge-requests?walletAddress=${encodeURIComponent(walletA)}`
    let r = await call(studentGET, 'GET', getPath)
    ok(r.status === 401 && r.body?.error === WALLET_PROOF_REQUIRED_MESSAGE, 'student route GET: no wallet proof → 401', String(r.status))
    r = await call(studentPOST, 'POST', '/api/student/badge-requests', undefined, { walletAddress: walletA })
    ok(r.status === 401 && r.body?.error === WALLET_PROOF_REQUIRED_MESSAGE, 'student route POST: no wallet proof → 401', String(r.status))
    r = await call(studentGET, 'GET', getPath, 'not-a-token')
    ok(r.status === 401, 'student route GET: an invalid Bearer token → 401', String(r.status))
    const otherTok = await challengeToken(other)
    ok(!!otherTok.token, 'signed challenge: a wallet signature over the challenge gives a session token')
    r = await call(studentGET, 'GET', getPath, otherTok.token)
    ok(r.status === 403 && r.body?.error === WALLET_PROOF_MISMATCH_MESSAGE && !JSON.stringify(r.body).includes('linked'), 'student route GET: proof for a different wallet → 403, says nothing about links', String(r.status))
    r = await call(studentPOST, 'POST', '/api/student/badge-requests', otherTok.token, { walletAddress: walletA })
    ok(r.status === 403, 'student route POST: proof for a different wallet → 403', String(r.status))
    const reused = await call(challengePOST, 'POST', '/api/auth/challenge', undefined, { address: other.addr.toString(), nonce: otherTok.nonce, signature: otherTok.signature })
    ok(reused.status === 401 && !reused.body?.token, 'signed challenge: a reused nonce is refused (one-time use)', String(reused.status))
    const startExp = await call(challengeGET as any, 'GET', '/api/auth/challenge')
    const realNow = Date.now
    let expired
    try {
      Date.now = () => realNow() + 6 * 60 * 1000
      const signature = Buffer.from(algosdk.signBytes(new TextEncoder().encode(startExp.body.message), other.sk)).toString('base64')
      expired = await call(challengePOST, 'POST', '/api/auth/challenge', undefined, { address: other.addr.toString(), nonce: startExp.body.nonce, signature })
    } finally {
      Date.now = realNow
    }
    ok(expired.status === 401 && !expired.body?.token, 'signed challenge: an expired nonce is refused', String(expired.status))
    const startBad = await call(challengeGET as any, 'GET', '/api/auth/challenge')
    const forged = Buffer.from(algosdk.signBytes(new TextEncoder().encode(startBad.body.message), acctS.sk)).toString('base64')
    const badSig = await call(challengePOST, 'POST', '/api/auth/challenge', undefined, { address: other.addr.toString(), nonce: startBad.body.nonce, signature: forged })
    ok(badSig.status === 401 && !badSig.body?.token, 'signed challenge: a signature from another key is refused', String(badSig.status))

    const mine = await challengeToken(acctS)
    r = await call(studentGET, 'GET', getPath, mine.token)
    ok(r.status === 200 && r.body?.data?.walletAddress === walletA, 'student route GET: valid wallet proof for this wallet → 200 with its own data', String(r.status))
    const campuses = (r.body?.data?.campuses ?? []) as Array<Record<string, unknown>>
    ok(campuses.every((c) => !('studentRowId' in c) && !('studentId' in c)) && !/studentRowId|"studentId"/.test(JSON.stringify(r.body)), 'student route GET: campuses list only campusId and campusName, never studentRowId or the campus studentId')
    // Offline: algod params (the genesis check) and account reads are mocked for this call.
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: any) => {
      const url = String(typeof input === 'string' ? input : input?.url ?? input)
      if (url.includes('/v2/transactions/params')) {
        return new Response(JSON.stringify({ 'genesis-id': 'testnet-v1.0', 'genesis-hash': '', 'last-round': 1, 'min-fee': 1000 }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ message: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    try {
      r = await call(studentPOST, 'POST', '/api/student/badge-requests', mine.token, { walletAddress: walletA })
    } finally {
      globalThis.fetch = realFetch
    }
    ok(r.status === 404, 'student route POST: valid wallet proof passes the gate (then the usual link/open checks: 404, wallet not linked)', String(r.status))
    r = await call(studentPOST, 'POST', '/api/student/badge-requests', mine.token, {})
    ok(r.status === 403, 'student route POST: proof given but no walletAddress in the body → 403', String(r.status))

    // Per-wallet limit (10 a minute): a fresh wallet with its own proof.
    const rl = algosdk.generateAccount()
    const rlTok = await challengeToken(rl)
    const rlPath = `/api/student/badge-requests?walletAddress=${encodeURIComponent(rl.addr.toString())}`
    const statuses: number[] = []
    for (let i = 0; i < 11; i++) statuses.push((await call(studentGET, 'GET', rlPath, rlTok.token)).status)
    ok(statuses.slice(0, 10).every((x) => x === 200) && statuses[10] === 429, 'student route: per-wallet limit, the 11th GET in a minute for one wallet → 429', statuses.join(','))
    // Student page proof: mC Wallet sign-in token only.
    const { mcWalletProofToken, MC_WALLET_SIGN_IN_MESSAGE } = await import('../../lib/student-request-client')
    ok(mcWalletProofToken('mc-wallet', 'tok-mc') === 'tok-mc', 'student page: mC Wallet with a sign-in token uses that token')
    ok(mcWalletProofToken('pera', 'tok-mc') === null && mcWalletProofToken('mc-wallet', null) === null && mcWalletProofToken(null, null) === null, 'student page: a non-mC wallet, or mC Wallet without a token, has no proof')
    ok(MC_WALLET_SIGN_IN_MESSAGE === 'Sign in with mC Wallet to file or view your metaBADGE requests.', 'student page: the sign-in message names mC Wallet')
    const studentPageSrc = readFileSync(join(ROOT, 'app/student/page.tsx'), 'utf8')
    ok(!/signChallengeMessage|obtainWalletProofToken|\/api\/auth\/challenge/.test(studentPageSrc) && studentPageSrc.includes('mcWalletProofToken(walletProvider, sessionToken)'), 'student page: no Pera challenge signing; the proof is the mC Wallet sign-in token')
    const ctxSrc = readFileSync(join(ROOT, 'contexts/wallet-context.tsx'), 'utf8')
    ok(!ctxSrc.includes('signChallengeMessage'), 'wallet context: signChallengeMessage (Pera challenge signing) is removed')

    // L3: production without AUTH_SESSION_SECRET fails closed with 503.
    const savedEnvSecret = { a: process.env.AUTH_SESSION_SECRET, s: process.env.STORAGE_INTERNAL_KEY, n: process.env.NODE_ENV }
    try {
      delete process.env.AUTH_SESSION_SECRET
      delete process.env.STORAGE_INTERNAL_KEY
      ;(process.env as any).NODE_ENV = 'production'
      r = await call(studentGET, 'GET', getPath, mine.token)
      ok(r.status === 503 && /AUTH_SESSION_SECRET/.test(r.body?.error ?? ''), 'student route GET: production with no AUTH_SESSION_SECRET → 503 server-config message', String(r.status))
      r = await call(studentPOST, 'POST', '/api/student/badge-requests', mine.token, { walletAddress: walletA })
      ok(r.status === 503, 'student route POST: production with no AUTH_SESSION_SECRET → 503', String(r.status))
      ;(process.env as any).NODE_ENV = savedEnvSecret.n ?? 'test'
      r = await call(studentGET, 'GET', getPath, mine.token)
      ok(r.status === 200, 'student route GET: outside production with no secret, the dev secret still works', String(r.status))
    } finally {
      if (savedEnvSecret.a === undefined) delete process.env.AUTH_SESSION_SECRET
      else process.env.AUTH_SESSION_SECRET = savedEnvSecret.a
      if (savedEnvSecret.s === undefined) delete process.env.STORAGE_INTERNAL_KEY
      else process.env.STORAGE_INTERNAL_KEY = savedEnvSecret.s
      ;(process.env as any).NODE_ENV = savedEnvSecret.n
    }

    const ipStatuses: number[] = []
    for (let i = 0; i < 31; i++) ipStatuses.push((await call(studentGET, 'GET', getPath)).status)
    ok(ipStatuses.every((x) => x === 401), 'student route: without proof the answer stays 401 before any limit or lookup', [...new Set(ipStatuses)].join(','))
  }

  // --- One open student-filed request per (campus, wallet): DB-level guard -------------------
  {
    const sdeps = (over: Partial<StudentBadgeRequestDeps> = {}): StudentBadgeRequestDeps => ({
      catalog, students, requests, issuances, network: 'testnet', readOptIn: async () => false, fetchParams: async () => ({ genesisID: 'testnet-v1.0' }), ...over,
    })
    const q = (sql: string, params: SqlParam[] = []) => db.all<Record<string, unknown>>(sql, params)
    const flags = async (id: number) => (await q(`SELECT "studentFiled" AS sf, "isOpen" AS io FROM badge_requests WHERE id = ?`, [id]))[0]
    const newLinked = async (campusId: number, sid: string) => {
      const w = algosdk.generateAccount().addr.toString()
      const h = randomBytes(32).toString('hex')
      const st = await students.createStudent({ campusId, studentId: sid })
      await students.linkStudent(st.id, { studentHash: '0x' + h, walletAddress: w })
      return w
    }

    const wC = await newLinked(south.id, 'DEMO-0007')
    const N = 8
    const results = await Promise.allSettled(Array.from({ length: N }, () => fileStudentBadgeRequest(sdeps(), { walletAddress: wC })))
    const created = results.filter((r) => r.status === 'fulfilled').length
    const refused = results.filter((r) => r.status === 'rejected' && (r.reason as AcademicError)?.status === 409 && (r.reason as Error).message === STUDENT_REQUEST_OPEN_MESSAGE).length
    const rows = (await q(`SELECT id FROM badge_requests WHERE walletAddress = ? AND "studentFiled" = 1`, [wC])).length
    const reasons = results.filter((r) => r.status === 'rejected' && ((r.reason as AcademicError)?.status !== 409 || (r.reason as Error).message !== STUDENT_REQUEST_OPEN_MESSAGE)).map((r) => String((r as PromiseRejectedResult).reason?.message ?? (r as PromiseRejectedResult).reason))
    if (reasons.length) console.log('parallel reasons:', [...new Set(reasons)])
    ok(created === 1 && refused === N - 1 && rows === 1, `${backendLabel()}: ${N} parallel student POSTs for one wallet → exactly 1 created, the rest 409 (one open request)`, `created ${created}, 409 ${refused}, rows ${rows}`)

    // The campus may still hold several open requests for one wallet (not limited by the student index).
    const campusFiled = await requests.create({ campusId: south.id, requestHash: '7'.repeat(48), studentRowId: (await students.listActiveStudentsByWallet(wC))[0].id, walletAddress: wC, hashVerified: false, walletVerified: false })
    ok(!!campusFiled.id, 'campus-filed requests for the same wallet are not limited by the student open-request index')
    await rejects(() => fileStudentBadgeRequest(sdeps(), { walletAddress: wC }), 409, 'student portal: a campus-filed open request also counts as open for the student → 409', STUDENT_REQUEST_OPEN_MESSAGE)

    // L3: approve's genesis check on the student route.
    const wG = await newLinked(south.id, 'DEMO-0008')
    const before = (await q(`SELECT id FROM badge_requests WHERE walletAddress = ?`, [wG])).length
    await rejects(() => fileStudentBadgeRequest(sdeps({ fetchParams: async () => ({ genesisID: 'mainnet-v1.0' }) }), { walletAddress: wG }), 409, 'student portal: algod reports MainNet genesis id → 409', MAINNET_BLOCKED_MESSAGE)
    await rejects(
      () => fileStudentBadgeRequest(sdeps({ fetchParams: async () => ({ genesisHash: MAINNET_GENESIS_HASH_B64 }) }), { walletAddress: wG }),
      409,
      'student portal: algod reports the MainNet genesis hash → 409',
      MAINNET_BLOCKED_MESSAGE
    )
    await rejects(
      () => fileStudentBadgeRequest(sdeps({ fetchParams: async () => { throw new Error('algod down') } }), { walletAddress: wG }),
      503,
      'student portal: algod unreachable → 503, nothing stored (fails closed)'
    )
    ok((await q(`SELECT id FROM badge_requests WHERE walletAddress = ?`, [wG])).length === before, 'student portal: genesis refusals store nothing')
    const g = await fileStudentBadgeRequest(sdeps({ fetchParams: async () => ({ genesisID: 'testnet-v1.0' }) }), { walletAddress: wG })
    ok(g.stage === 'pending_verification', 'student portal: TestNet genesis → request filed')
  }

  // --- isOpen follows seal and release; migration fails loudly on open student-filed duplicates ---
  {
    const q = (sql: string, params: SqlParam[] = []) => db.all<Record<string, unknown>>(sql, params)
    const isOpenOf = async (id: number) => Number((await q(`SELECT "isOpen" AS io FROM badge_requests WHERE id = ?`, [id]))[0].io)
    const wO = algosdk.generateAccount().addr.toString()
    const stO = await students.createStudent({ campusId: south.id, studentId: 'DEMO-0010' })
    await students.linkStudent(stO.id, { studentHash: '0x' + randomBytes(32).toString('hex'), walletAddress: wO })
    const sdeps: StudentBadgeRequestDeps = { catalog, students, requests, issuances, network: 'testnet', readOptIn: async () => false, fetchParams: async () => ({ genesisID: 'testnet-v1.0' }) }
    const r1 = await fileStudentBadgeRequest(sdeps, { walletAddress: wO })
    ok((await isOpenOf(r1.id)) === 1, 'open flag: a newly filed request is open')
    optIn(wO)
    optIn(issuer, false, 1000)
    await verifyBadgeRequestWallet(deps(), { campusId: south.id, requestHash: r1.requestHash }, by)
    const i1 = await approveBadgeRequest(deps(), { campusId: south.id, requestHash: r1.requestHash, courseId: southCourse.id, term: 'T', sessionAsa: 7 }, by)
    ok(i1.status === 'seal_queued' && (await isOpenOf(r1.id)) === 1, 'open flag: waiting for its seal group is still open')
    await rejects(() => fileStudentBadgeRequest(sdeps, { walletAddress: wO }), 409, 'student portal: while the seal group is waiting the request is open → 409', STUDENT_REQUEST_OPEN_MESSAGE)
    const i1r = await issuances.release(i1.id, by)
    ok(i1r.status === 'released' && (await isOpenOf(r1.id)) === 1, 'open flag: a released request stays open (the campus can approve it again)')
    await rejects(() => fileStudentBadgeRequest(sdeps, { walletAddress: wO }), 409, 'student portal: a released request counts as open → 409', STUDENT_REQUEST_OPEN_MESSAGE)
  }

  // --- Migration: existing open student-filed duplicates → loud failure naming only row ids ------
  {
    const legacy = await openTestDb(work, 'legacy-student-open.db')
    const L = legacy.db
    const w1 = algosdk.generateAccount().addr.toString()
    await L.run(`INSERT INTO campuses (name, code, createdAt, updatedAt) VALUES ('Legacy', 'LGC', 'now', 'now')`)
    await L.run(`INSERT INTO students (campusId, studentId, source, createdAt, updatedAt) VALUES (1, 'DEMO-0011', 'single', 'now', 'now')`)
    await L.run(`DROP INDEX IF EXISTS ux_badge_requests_student_open_wallet`)
    for (const h of ['a1', 'b2', 'c3']) {
      await L.run(
        `INSERT INTO badge_requests (campusId, requestHash, studentRowId, walletAddress, requestedAt) VALUES (1, ?, 1, ?, 'now')`,
        [h.repeat(24), w1]
      )
    }
    // Go back to the pre-v6 shape: drop the two new columns, and (Postgres) record version 7.
    for (const col of ['"studentFiled"', '"isOpen"']) {
      try {
        await L.run(`DROP INDEX IF EXISTS ux_badge_requests_student_open_wallet`)
        await L.run(`ALTER TABLE badge_requests DROP COLUMN ${col}`)
      } catch (e) {
        console.log('drop column', col, String((e as Error).message))
      }
    }
    if (legacy.raw) legacy.raw.pragma('user_version = 5')
    else await L.run(`UPDATE schema_version SET version = 7`)
    const migrate = async () => {
      if (legacy.raw) ensureAcademicSchema(legacy.raw)
      else await ensurePostgresSchema(L as PgSqlDb)
    }
    const hasIndex = async () =>
      (await L.all<Record<string, unknown>>(
        legacy.raw
          ? `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ux_badge_requests_student_open_wallet'`
          : `SELECT indexname FROM pg_indexes WHERE indexname = 'ux_badge_requests_student_open_wallet'`
      )).length > 0
    let err: Error | null = null
    try {
      await migrate()
    } catch (e) {
      err = e as Error
    }
    const ids = (await L.all<{ id: number }>(`SELECT id FROM badge_requests ORDER BY id`)).map((r) => Number(r.id))
    ok(!err && (await hasIndex()) && (await legacy.schemaVersion()) === (legacy.raw ? 9 : 11), `${backendLabel()} migration: several open campus-filed requests for one wallet are not duplicates; the schema migrates`, err?.message ?? '')
    // The same open rows, now student-filed, with the index gone again (as before v6 / v8).
    await L.run(`DROP INDEX IF EXISTS ux_badge_requests_student_open_wallet`)
    await L.run(`UPDATE badge_requests SET "studentFiled" = 1`)
    if (legacy.raw) legacy.raw.pragma('user_version = 5')
    else await L.run(`UPDATE schema_version SET version = 7`)
    try {
      await migrate()
    } catch (e) {
      err = e as Error
    }
    ok(
      !!err && err.message.includes(`ids ${ids.join(', ')}`) && /Resolve the duplicates first\. No rows were changed\./.test(err.message) && !err.message.includes(w1),
      `${backendLabel()} migration: open student-filed duplicates → loud failure naming only the row ids`,
      err?.message ?? 'no error'
    )
    ok(!(await hasIndex()) && (await legacy.schemaVersion()) === (legacy.raw ? 5 : 7), `${backendLabel()} migration: the failed migration creates no index and keeps the old version`)
    await L.run(`DELETE FROM badge_requests WHERE id != ?`, [ids[0]])
    await migrate()
    ok((await legacy.schemaVersion()) === (legacy.raw ? 9 : 11), `${backendLabel()} migration: once the duplicates are gone, the schema reaches v9 (SQLite) / v11 (Postgres)`)
    await legacy.close()
  }

  // --- Rate-limit client IP: rightmost X-Forwarded-For hop when proxy headers are trusted -------
  {
    const { trustedClientIp } = await import('../../lib/rate-limit')
    const saved = { t: process.env.TRUST_PROXY_HEADERS, v: process.env.VERCEL }
    try {
      delete process.env.VERCEL
      process.env.TRUST_PROXY_HEADERS = 'true'
      const req = new Request('http://localhost/api/x', { headers: { 'x-forwarded-for': '203.0.113.9, 192.0.2.10' } })
      ok(trustedClientIp(req) === '192.0.2.10', 'rate limit: TRUST_PROXY_HEADERS=true uses the rightmost X-Forwarded-For hop', trustedClientIp(req))
      delete process.env.TRUST_PROXY_HEADERS
      ok(trustedClientIp(req) === 'untrusted-shared', 'rate limit: without TRUST_PROXY_HEADERS every caller shares one bucket')
    } finally {
      if (saved.t === undefined) delete process.env.TRUST_PROXY_HEADERS
      else process.env.TRUST_PROXY_HEADERS = saved.t
      if (saved.v === undefined) delete process.env.VERCEL
      else process.env.VERCEL = saved.v
    }
  }

  // --- Wording -------------------------------------------------------------------------------
  // Built from fragments so a repo-wide grep for these words only finds real wording.
  const forbidden = new RegExp([['re', 'vok'], ['re', 'vocab'], ['perm', 'anent'], ['irre', 'versib'], ['for', 'ever'], ['blank badge ', 'token'], ['\\bcla', 'sses\\b']].map((p) => p.join('')).join('|'), 'i')
  for (const f of ['README.md', 'docs/second-badge-transfer.md', 'lib/badge-issuance.ts', 'lib/badge-request-api.ts', 'lib/badge-requests.ts', 'lib/badge-request-server.ts', 'lib/issuance-network.ts', 'lib/issuance-client.ts', 'app/university-admin/page.tsx']) {
    ok(!forbidden.test(readFileSync(join(ROOT, f), 'utf8')), `${f}: no forbidden wording`)
  }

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
  await t.close()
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
