/**
 * Unit checks for student records, Campus Treasury seed queue, campus scoping,
 * and STUDENT_ID_VERIFY. No HTTP server and no network.
 *
 *   node --import tsx scripts/admin/check-students.ts               (SQLite)
 *   TEST_DB=pglite node --import tsx scripts/admin/check-students.ts (embedded Postgres)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import algosdk from 'algosdk'
import {
  AcademicError,
  AcademicStructureRepo,
  ACADEMIC_SCHEMA_VERSION,
} from '../../lib/academic-structure'
import { StudentRecordsRepo, parseStudentCsv, validateStudentHash, STUDENT_IMPORT_ROW_CAP, TREASURY_SEED_NOTE } from '../../lib/student-records'
import { withCampusScope, campusScopeTokensFor, parseAdminCampusScopes } from '../../lib/admin-campus-scope'
import { isStudentIdVerifyEnabled, walletLinkedToActiveStudent } from '../../lib/student-id-verify'
import { createStudentStore, resetPostgresSqlDbForTests } from '../../lib/storage'
import { backendLabel, openTestDb, EXPECTED_SCHEMA_VERSION } from './test-db'
import type { AdminSessionPayload } from '../../lib/admin-session-token'


let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

function session(over: Partial<AdminSessionPayload>): AdminSessionPayload {
  const now = Math.floor(Date.now() / 1000)
  return {
    sub: over.email || 'advisor@example.edu',
    email: 'advisor@example.edu',
    role: over.isSuperAdmin ? 'super_admin' : 'university_admin',
    isSuperAdmin: false,
    campusScopes: ['NTH'],
    provider: 'google',
    iat: now,
    exp: now + 300,
    ...over,
  }
}

const work = mkdtempSync(join(tmpdir(), 'mc-students-'))

async function main() {
try {
  console.log(`backend: ${backendLabel()}`)
  const t = await openTestDb(work)
  ok((await t.schemaVersion()) === EXPECTED_SCHEMA_VERSION, 'student tables live on the current schema')
  const tables = await t.tables()
  ok(tables.includes('students') && tables.includes('treasury_seeds'), 'students and treasury_seeds tables exist')
  ok(!('deleteStudent' in new StudentRecordsRepo(t.db)), 'student store has no delete method')

  const catalog = new AcademicStructureRepo(t.db)
  const students = new StudentRecordsRepo(t.db)
  const north = await catalog.createCampus({ name: 'North Campus', code: 'NTH' })
  const south = await catalog.createCampus({ name: 'South Campus', code: 'STH' })

  const acctA = algosdk.generateAccount()
  const acctB = algosdk.generateAccount()
  const treasury = algosdk.generateAccount()
  const hashA = 'sha256hash0000aaaa'
  const hashB = 'sha256hash0000bbbb'

  const s1 = await students.createStudent({ campusId: north.id, studentId: 'S10001', name: 'Alex Example', source: 'single' })
  ok(s1.studentId === 'S10001' && s1.source === 'single' && s1.studentHash == null, 'single create stores SIS id and leaves hash unset')
  ok(s1.name === 'Alex Example' && !('email' in s1 && (s1 as { email?: string }).email), 'optional name is stored; no extra PII fields required')

  try {
    await students.createStudent({ campusId: north.id, studentId: 'S10001' })
    ok(false, 'duplicate Student ID should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'duplicate (campus, studentId) → 409')
  }

  const imported = await students.importStudents(north.id, [
    { studentId: 'S10001', name: 'Alex Example' },
    { studentId: 'S10002', name: 'Blair Example' },
    { student_id: 'S10003' },
    { studentId: 'S10001', name: 'Alex Updated' },
    { name: 'Missing id' },
  ])
  ok(imported.summary.unchanged === 1 && imported.summary.created === 2 && imported.summary.updated === 1 && imported.summary.error === 1,
    'import is idempotent and returns per-row created/updated/unchanged/error',
    JSON.stringify(imported.summary))
  ok((await students.getStudent(s1.id)).name === 'Alex Updated', 'import updates the optional name')

  try {
    await students.importStudents(north.id, Array.from({ length: STUDENT_IMPORT_ROW_CAP + 1 }, (_, i) => ({ studentId: `X${i}` })))
    ok(false, 'over-cap import should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 400, `import cap ${STUDENT_IMPORT_ROW_CAP} → 400`)
  }

  const csv = parseStudentCsv('student_id,name\nS20001,Casey Example\nS20002,')
  ok(csv.length === 2 && csv[0].student_id === 'S20001', 'CSV parser reads student_id header')
  const quoted = parseStudentCsv('student_id,name\r\nS10017,"Alex\nExample"\r\nS10018,"Doe, ""Jo"""\n')
  ok(
    quoted.length === 2 &&
      quoted[0].student_id === 'S10017' &&
      quoted[0].name === 'Alex\nExample' &&
      quoted[1].student_id === 'S10018' &&
      quoted[1].name === 'Doe, "Jo"' &&
      !quoted.some((r) => r.student_id === 'Example'),
    'CSV parser keeps embedded newlines, commas and quotes inside one field (no invented rows)'
  )
  try {
    parseStudentCsv('student_id,name\nS10019,"unterminated')
    ok(false, 'unterminated quote should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 400, 'CSV with an unterminated quote → 400')
  }

  const southStudent = await students.createStudent({ campusId: south.id, studentId: 'S10001' })
  ok(southStudent.campusId === south.id, 'same Student ID is allowed on a different campus')

  try {
    await students.createStudent({ campusId: north.id, studentId: 'S10001', studentHash: 'S10001-not-the-same' })
    ok(false, 'hash without wallet should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 400, 'studentHash and walletAddress must be provided together')
  }

  for (const h of ['salt0000S10001pepper', 'xxs10001yyyyyyyyyyyy']) {
    try {
      await students.linkStudent(s1.id, { studentHash: h, walletAddress: acctA.addr.toString() })
      ok(false, `hash containing Student ID (${h}) should throw`)
    } catch (e) {
      ok(e instanceof AcademicError && e.status === 400, `hash containing the Student ID (${h}) → 400`)
    }
  }
  ok(validateStudentHash('a1b2c3d4e5f60718293a', 'A1B') === 'a1b2c3d4e5f60718293a', 'contains-check skipped for Student IDs under 4 chars')
  ok(validateStudentHash('zzzzs1zzzzzzzzzzzzzz', 'S1') === 'zzzzs1zzzzzzzzzzzzzz', 'short ID "S1" inside a random hash is allowed')
  try {
    validateStudentHash('xxxxA1B2yyyyyyyyyyyy', 'A1B2')
    ok(false, '4-char ID inside hash should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 400, 'contains-check applies at 4 chars (A1B2) → 400')
  }
  try {
    await students.linkStudent(s1.id, { studentHash: 'S10001', walletAddress: acctA.addr.toString() })
    ok(false, 'hash equal to Student ID should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 400, 'studentHash must not equal the Student ID')
  }

  try {
    await students.linkStudent(s1.id, { studentHash: hashA, walletAddress: 'not-an-address' })
    ok(false, 'invalid wallet should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 400, 'invalid Algorand address → 400')
  }

  const linked = await students.linkStudent(s1.id, { studentHash: hashA, walletAddress: acctA.addr.toString() })
  ok(linked.studentHash === hashA && linked.walletAddress === acctA.addr.toString() && typeof linked.linkedAt === 'string', 'link stores hash and wallet')
  ok((await students.linkStudent(s1.id, { studentHash: hashA, walletAddress: acctA.addr.toString() })).linkedAt === linked.linkedAt, 're-link with the same values is idempotent')
  try {
    await students.linkStudent(s1.id, { studentHash: hashB, walletAddress: acctA.addr.toString() })
    ok(false, 'relink to a different hash should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'existing hash cannot be replaced → 409')
  }

  const createdRow = imported.results.find((r) => r.status === 'created' && r.studentId === 'S10002')
  if (!createdRow || createdRow.status === 'error') throw new Error('expected S10002 to be created')
  const s2 = await students.getStudent(createdRow.id)
  await students.linkStudent(s2.id, { studentHash: hashB, walletAddress: acctB.addr.toString() })

  ok((await students.findActiveStudentByWallet(acctA.addr.toString()))?.id === s1.id, 'findActiveStudentByWallet finds the linked student')
  const archived = await students.archiveStudent(s1.id)
  ok(archived.archivedAt != null, 'archiveStudent sets archivedAt')
  ok((await students.listStudents(north.id)).every((s) => s.id !== s1.id), 'list hides archived students')
  ok(await students.findActiveStudentByWallet(acctA.addr.toString()) == null, 'archived student is not an active wallet link')
  await students.unarchiveStudent(s1.id)
  ok((await students.findActiveStudentByWallet(acctA.addr.toString()))?.id === s1.id, 'unarchive restores the active wallet link')

  await catalog.archiveCampus(south.id)
  try {
    await students.createStudent({ campusId: south.id, studentId: 'S99999' })
    ok(false, 'create on archived campus should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'cannot add a student to an archived campus → 409')
  }
  await catalog.unarchiveCampus(south.id)

  const queue = await students.listSeedQueue(north.id)
  ok(queue.length === 2 && queue.every((s) => s.studentHash && s.walletAddress), 'seed queue lists linked, unseeded students')

  for (const amount of [100_000_001, Number.MAX_SAFE_INTEGER]) {
    try {
      await students.queueSeed(north.id, s1.id, { treasuryAddress: treasury.addr.toString(), amountMicroAlgos: amount, network: 'testnet' })
      ok(false, `seed of ${amount} microAlgos should throw`)
    } catch (e) {
      ok(e instanceof AcademicError && e.status === 400, `seed above 100 ALGO (${amount}) → 400`)
    }
  }
  const seed = await students.queueSeed(north.id, s1.id, {
    treasuryAddress: treasury.addr.toString(),
    amountMicroAlgos: 1000000,
    network: 'testnet',
    queuedBy: 'admin@example.edu',
  })
  ok(seed.note === TREASURY_SEED_NOTE && seed.payment.note === 'mcseed/1' && seed.payment.signed === false, 'seed payment uses mcseed/1 and is unsigned')
  ok(seed.payment.to === acctA.addr.toString() && seed.payment.from === treasury.addr.toString() && seed.payment.amountMicroAlgos === 1000000, 'unsigned payment has treasury, wallet and 1.0 ALGO')
  const paymentText = JSON.stringify(seed.payment)
  ok(!paymentText.includes('S10001') && !paymentText.includes('Alex') && !paymentText.includes('example.edu'), 'unsigned payment has no Student ID, name or email')
  ok((await students.listSeedQueue(north.id)).every((s) => s.id !== s1.id), 'seeded student leaves the queue')
  ok((await students.listSeedHistory(north.id)).length === 1, 'seed history has the queued payment')
  try {
    await students.queueSeed(north.id, s1.id, {
      treasuryAddress: treasury.addr.toString(),
      amountMicroAlgos: 1000000,
      network: 'testnet',
    })
    ok(false, 'second seed for the same hash should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'one seed per student hash per campus → 409')
  }

  // Campus scoping
  ok(campusScopeTokensFor('advisor@example.edu', false, 'advisor@example.edu:NTH')?.join() === 'NTH', 'ADMIN_CAMPUS_SCOPES parses email:code')
  ok(campusScopeTokensFor('boss@example.edu', true, 'advisor@example.edu:NTH') === null, 'super admin scope is all campuses (null)')
  ok(parseAdminCampusScopes('advisor@example.edu:NTH+STH').get('advisor@example.edu')?.length === 2, 'plus-separated campus list')
  const scoped = withCampusScope(catalog, session({ campusScopes: ['NTH'] }))
  ok((await scoped.listCampuses()).every((c) => c.code === 'NTH') && (await scoped.listCampuses()).length === 1, 'university admin listCampuses is scoped')
  ok((await scoped.getCampus(north.id)).id === north.id, 'university admin can read their campus')
  try {
    await scoped.getCampus(south.id)
    ok(false, 'cross-campus get should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 403, 'university admin GET other campus → 403')
  }
  try {
    await scoped.createCampus({ name: 'West', code: 'WST' })
    ok(false, 'university admin createCampus should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 403, 'university admin cannot create a campus → 403')
  }
  try {
    await scoped.createDepartment({ campusId: south.id, name: 'Physics', code: 'PHY' })
    ok(false, 'cross-campus department create should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 403, 'university admin POST department on other campus → 403')
  }
  const dept = await scoped.createDepartment({ campusId: north.id, name: 'Computer Science', code: 'CS' })
  ok(dept.campusId === north.id, 'university admin can write their own campus')
  const passThrough = withCampusScope(catalog, session({ email: 'boss@example.edu', isSuperAdmin: true, campusScopes: null }))
  ok((await passThrough.listCampuses()).length === (await catalog.listCampuses()).length, 'super admin is not scoped')

  // STUDENT_ID_VERIFY helper (env default is off)
  const prev = process.env.STUDENT_ID_VERIFY
  delete process.env.STUDENT_ID_VERIFY
  ok(!isStudentIdVerifyEnabled(), 'STUDENT_ID_VERIFY defaults to off')
  process.env.STUDENT_ID_VERIFY = 'true'
  ok(isStudentIdVerifyEnabled(), 'STUDENT_ID_VERIFY=true enables the filter')
  ok(await walletLinkedToActiveStudent(students, acctA.addr.toString()), 'linked active wallet passes the filter')
  ok(!(await walletLinkedToActiveStudent(students, algosdk.generateAccount().addr.toString())), 'unknown wallet is filtered out')
  await students.archiveStudent(s2.id)
  ok(!(await walletLinkedToActiveStudent(students, acctB.addr.toString())), 'archived student wallet is filtered out')
  if (prev === undefined) delete process.env.STUDENT_ID_VERIFY
  else process.env.STUDENT_ID_VERIFY = prev

  await t.close()

  // DATABASE_URL selects the Postgres adapter; construction is lazy and never connects
  // (placeholder documentation address; no query is made).
  resetPostgresSqlDbForTests()
  const pgStudents = createStudentStore({ databaseUrl: 'postgres://user:password@192.0.2.10/db?sslmode=require' })
  ok(pgStudents instanceof StudentRecordsRepo && typeof pgStudents.listStudents === 'function', 'DATABASE_URL selects the Postgres student adapter (lazy, no connection)')
  resetPostgresSqlDbForTests()
  const sqliteStudents = createStudentStore({ dbPath: join(work, 'factory.db'), databaseUrl: null })
  ok((await sqliteStudents.listStudents()).length === 0, 'databaseUrl: null forces the SQLite student adapter')
} finally {
  rmSync(work, { recursive: true, force: true })
}
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  })
