/**
 * Postgres-specific checks for the SqlDb layer and schema, on an embedded in-process
 * Postgres (@electric-sql/pglite, in memory). Never connects to a remote database
 * and never reads DATABASE_URL. Nothing signed or sent.
 *
 *   node --import tsx scripts/admin/check-postgres-adapter.ts
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import algosdk from 'algosdk'
import { PGlite } from '@electric-sql/pglite'
import { AcademicError, AcademicStructureRepo, ACADEMIC_SCHEMA_VERSION, ensureAcademicSchema } from '../../lib/academic-structure'
import { StudentRecordsRepo } from '../../lib/student-records'
import { BadgeIssuanceRepo } from '../../lib/badge-issuance'
import { BlankMcTokenRepo } from '../../lib/blank-mc-tokens'
import {
  PgSqlDb,
  isForeignKeyViolation,
  isUniqueViolation,
  singleConnectionPool,
  sqliteSqlDb,
  toPgPlaceholders,
  type PgPoolLike,
  type SqlDb,
} from '../../lib/storage/sql-db'
import { Pool } from '@neondatabase/serverless'
import { createPgSqlDb, NEON_CONNECTION_TIMEOUT_MS, neonPoolConfig } from '../../lib/storage/postgres'
import { ensurePostgresSchema, readPostgresSchemaVersion, POSTGRES_SCHEMA_STATEMENTS, POSTGRES_SCHEMA_VERSION } from '../../lib/storage/postgres-schema'
import {
  createCatalogStore,
  createStudentStore,
  getBadgeIssuanceStore,
  getBlankMcTokenStore,
  resetBadgeIssuanceStoreForTests,
  resetBlankMcTokenStoreForTests,
  resetPostgresSqlDbForTests,
} from '../../lib/storage'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
async function rejects(fn: () => Promise<unknown>, status: number, label: string, message?: string) {
  try {
    await fn()
    ok(false, label, 'did not throw')
  } catch (e) {
    ok(
      e instanceof AcademicError && e.status === status && (message === undefined || e.message === message),
      label,
      e instanceof AcademicError ? `${e.status} ${e.message}` : String(e)
    )
  }
}

/** Placeholder only (documentation address); the factory checks below never query it. */
const PLACEHOLDER_URL = 'postgres://user:password@192.0.2.10/db?sslmode=require'

async function openPg(): Promise<PgSqlDb> {
  const db = createPgSqlDb(singleConnectionPool(new PGlite()))
  await ensurePostgresSchema(db)
  return db
}

/** Same fixtures on any backend; returns every record shape for comparison. */
async function seed(db: SqlDb) {
  const catalog = new AcademicStructureRepo(db)
  const students = new StudentRecordsRepo(db)
  const pool = new BlankMcTokenRepo(db)
  const issuances = new BadgeIssuanceRepo(db)
  const campus = await catalog.createCampus({ name: 'North Campus', code: 'NTH', location: 'Springfield' })
  const dept = await catalog.createDepartment({ campusId: campus.id, name: 'Computer Science', code: 'CS' })
  const course = await catalog.createCourse({ departmentId: dept.id, name: 'Intro', code: 'CS101', credits: 4 })
  const wallet = algosdk.generateAccount().addr.toString()
  const issuer = algosdk.generateAccount().addr.toString()
  const student = await students.createStudent({ campusId: campus.id, studentId: 'S1', name: 'Ada' })
  const linked = await students.linkStudent(student.id, { studentHash: '0x' + 'ab'.repeat(32), walletAddress: wallet })
  const seedRec = await students.queueSeed(campus.id, student.id, { treasuryAddress: issuer, amountMicroAlgos: 1_000_000, network: 'testnet' })
  const bigAsa = 2 ** 40 + 7 // beyond int4: must round-trip as a JS number
  const token = await pool.record({ campusId: campus.id, asaId: bigAsa, issuerAddress: issuer, chainVerified: true, network: 'testnet' })
  const note = { standard: 'arc69', description: 'x', properties: {} } as never
  const issuance = await issuances.approve({
    campusId: campus.id, requestHash: 'a'.repeat(48), studentRowId: student.id, courseId: course.id, sessionAsa: 2 ** 33,
    walletAddress: wallet, issuerAddress: issuer, term: 'Fall 2026', hashVerified: true, note, noteJson: '{"standard":"arc69"}', network: 'testnet',
  })
  return {
    campus: await catalog.getCampus(campus.id),
    campuses: await catalog.listCampuses(),
    department: await catalog.getDepartment(dept.id),
    course: await catalog.getCourse(course.id),
    student: linked,
    seed: seedRec,
    token: (await pool.findByAsa(bigAsa))!,
    tokenRecorded: token,
    issuance,
    bigAsa,
  }
}

function shape(v: unknown): string {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v
  return Object.keys(v as object)
    .sort()
    .map((k) => `${k}:${shape((v as Record<string, unknown>)[k])}`)
    .join(',')
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'mc-pg-'))
  try {
    // --- Placeholders ---------------------------------------------------------
    ok(toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b IN (?, ?)') === 'SELECT * FROM t WHERE a = $1 AND b IN ($2, $3)', '? placeholders become $1..$n')

    // --- Schema: idempotent, versioned, constraints -------------------------------
    const pg = await openPg()
    ok((await readPostgresSchemaVersion(pg)) === POSTGRES_SCHEMA_VERSION && POSTGRES_SCHEMA_VERSION === 6 && ACADEMIC_SCHEMA_VERSION === 4, 'schema_version table records version 6 (SQLite stays at 4)')
    await ensurePostgresSchema(pg)
    await ensurePostgresSchema(pg)
    ok((await readPostgresSchemaVersion(pg)) === 6, 'ensurePostgresSchema is idempotent (ran 3 times)')
    const versions = await pg.rawQuery('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM schema_version')
    ok(Number(versions.rows[0].n) === 1, 'schema_version keeps a single row')
    ok(POSTGRES_SCHEMA_STATEMENTS.every((s) => /^\s*CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS/.test(s)), 'every DDL statement is CREATE ... IF NOT EXISTS')
    const tables = (await pg.rawQuery(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((r) => String(r.tablename))
    ok(['badge_issuances', 'blank_mc_tokens', 'campuses', 'courses', 'departments', 'schema_version', 'students', 'transcripts', 'treasury_seeds', 'university_signups'].every((t) => tables.includes(t)), 'all store tables exist', tables.join(','))
    const idx = (await pg.rawQuery(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`)).rows
    const def = (name: string) => String(idx.find((r) => r.indexname === name)?.indexdef ?? '')
    ok(/lower\(code\)/.test(def('ux_campuses_code_active')) && /archivedat IS NULL/i.test(def('ux_campuses_code_active')), 'campus code unique is lower(code) on active rows')
    ok(/status <> 'released'/.test(def('ux_badge_issuances_campus_request')) && /status <> 'released'/.test(def('ux_badge_issuances_asa')), 'issuance uniques are partial (status != released)')
    ok(/lower\(contactemail\)/i.test(def('ux_signups_pending_email')) && /status = 'pending'/.test(def('ux_signups_pending_email')), 'pending sign-up email unique is lower(contactEmail) WHERE status = pending')
    const cols = (await pg.rawQuery(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'`)).rows
    const typeOf = (t: string, c: string) => String(cols.find((r) => r.table_name === t && r.column_name === c)?.data_type ?? '')
    ok(typeOf('blank_mc_tokens', 'asaid') === 'bigint' && typeOf('badge_issuances', 'sessionasa') === 'bigint' && typeOf('treasury_seeds', 'amountmicroalgos') === 'bigint', 'asaId, sessionAsa and amountMicroAlgos are BIGINT')
    ok(typeOf('campuses', 'createdat') === 'text' && typeOf('badge_issuances', 'approvedat') === 'text', 'timestamps stay TEXT (ISO strings), as on SQLite')

    // CHECK and FK constraints
    try {
      await pg.run(`INSERT INTO blank_mc_tokens (campusId, asaId, issuerAddress, status, network, recordedAt) VALUES (1, 1, 'x', 'bogus', 'testnet', 'now')`)
      ok(false, 'bad status should fail')
    } catch (e) {
      ok(String((e as { code?: string }).code) === '23514' || String((e as { code?: string }).code) === '23503', 'CHECK / FK constraints reject a bad blank_mc_tokens row', String((e as { code?: string }).code))
    }
    try {
      await pg.run(`INSERT INTO departments (campusId, name, code, createdAt, updatedAt) VALUES (999, 'x', 'x', 'now', 'now')`)
      ok(false, 'FK should fail')
    } catch (e) {
      ok(isForeignKeyViolation(e), 'a missing campus is a foreign-key violation (pg 23503)')
    }

    // --- Record shapes identical to SQLite ----------------------------------------
    const raw = new Database(join(work, 'parity.db'))
    ensureAcademicSchema(raw)
    const a = await seed(sqliteSqlDb(raw))
    const b = await seed(pg)
    for (const k of ['campus', 'campuses', 'department', 'course', 'student', 'seed', 'token', 'tokenRecorded', 'issuance'] as const) {
      ok(shape(a[k]) === shape(b[k]), `${k} record has the same keys and value types on SQLite and Postgres`, shape(a[k]) === shape(b[k]) ? '' : `\n    sqlite: ${shape(a[k])}\n    pg:     ${shape(b[k])}`)
    }
    ok(b.token.asaId === b.bigAsa && typeof b.token.asaId === 'number', 'a BIGINT ASA id beyond int4 round-trips as a JS number')
    ok(b.issuance.sessionAsa === 2 ** 33 && b.issuance.asaId === b.bigAsa, 'sessionAsa / asaId BIGINTs come back as numbers on the issuance')
    ok(b.campus.departmentCount === 1 && typeof b.department.courseCount === 'number', 'COUNT subqueries come back as numbers')
    ok(b.seed.amountMicroAlgos === 1_000_000 && b.seed.payment.amountMicroAlgos === 1_000_000, 'seed amountMicroAlgos is a number')
    raw.close()

    // node-postgres / Neon return int8 as strings: the layer converts them.
    const fakePool: PgPoolLike = {
      async connect() {
        return {
          async query() {
            return { rows: [{ id: '5', asaid: '1099511627783', campusid: '2', chainverified: 1, status: 'available' }], rowCount: 1 }
          },
          release() {},
        }
      },
    }
    const fake = new PgSqlDb(fakePool)
    const row = await fake.get<{ id: number; asaId: number; campusId: number; chainVerified: number }>('SELECT 1')
    ok(row?.id === 5 && row.asaId === 1099511627783 && row.campusId === 2 && row.chainVerified === 1, 'string int8 values (node-postgres/Neon) become numbers and keys become camelCase')

    // --- 23505 → same 409 messages ------------------------------------------------
    const catalog = new AcademicStructureRepo(pg)
    const students = new StudentRecordsRepo(pg)
    const pool = new BlankMcTokenRepo(pg)
    await rejects(() => catalog.createCampus({ name: 'NORTH CAMPUS', code: 'ZZZ' }), 409, 'duplicate campus name (any case) → 409', 'A campus with that name or code already exists')
    await rejects(() => students.createStudent({ campusId: b.campus.id, studentId: 's1' }), 409, 'duplicate Student ID (any case) → 409', 'A student with that Student ID, hash or wallet already exists on this campus')
    await rejects(() => pool.record({ campusId: b.campus.id, asaId: b.bigAsa, issuerAddress: 'x', chainVerified: false, network: 'testnet' }), 409, 'duplicate blank mC Token ASA → 409', 'That ASA id is already in the blank mC Token pool')
    try {
      await pg.run(`INSERT INTO campuses (name, code, createdAt, updatedAt) VALUES ('North Campus', 'Q', 'now', 'now')`)
      ok(false, 'raw duplicate campus name should fail')
    } catch (e) {
      ok(isUniqueViolation(e) && (e as { code?: string }).code === '23505', 'raw duplicate is pg 23505 and isUniqueViolation recognises it')
    }
    ok((await students.findStudentByCampusStudentId(b.campus.id, 's1'))?.id === b.student.id, 'Student ID lookup ignores case (lower() = lower())')

    // --- Transactions: rollback, savepoints, import -------------------------------------
    await pg
      .transaction(async () => {
        await pg.run(`INSERT INTO campuses (name, code, createdAt, updatedAt) VALUES ('Rollback', 'RB', 'now', 'now')`)
        throw new Error('boom')
      })
      .catch(() => undefined)
    ok(!(await catalog.listCampuses()).some((c) => c.code === 'RB'), 'a failed transaction rolls back its writes')
    const imported = await students.importStudents(b.campus.id, [
      { studentId: 'S100' },
      { studentId: 'S1' }, // existing → unchanged
      { studentId: 'bad id!' }, // validation error
      { studentId: 'S101', name: 'Grace' },
    ])
    ok(imported.summary.created === 2 && imported.summary.unchanged === 1 && imported.summary.error === 1, 'import continues after a bad row inside the Postgres transaction (savepoints)', JSON.stringify(imported.summary))
    // Constraint error inside the import transaction (duplicate in the same batch, differing only in case)
    const dupBatch = await students.importStudents(b.campus.id, [{ studentId: 'S200' }, { studentId: 's200' }, { studentId: 'S201' }])
    ok(dupBatch.summary.created === 2 && dupBatch.summary.unchanged === 1, 'case-insensitive duplicate in one batch is handled and later rows still commit', JSON.stringify(dupBatch.summary))

    // --- Archive cascade is atomic -------------------------------------------------------
    await catalog.archiveCampus(b.campus.id)
    ok((await catalog.getDepartment(b.department.id)).archivedAt !== null && (await catalog.getCourse(b.course.id)).archivedAt !== null, 'archiveCampus cascades in one Postgres transaction')
    await catalog.unarchiveCampus(b.campus.id)

    // --- Reservation: concurrent approvals never share a blank mC Token --------------------
    const issuances = new BadgeIssuanceRepo(pg)
    const issuer2 = algosdk.generateAccount().addr.toString()
    await pool.record({ campusId: b.campus.id, asaId: 9001, issuerAddress: issuer2, chainVerified: false, network: 'testnet' })
    await pool.record({ campusId: b.campus.id, asaId: 9002, issuerAddress: issuer2, chainVerified: false, network: 'testnet' })
    const base = {
      campusId: b.campus.id, studentRowId: b.student.id, courseId: b.course.id, sessionAsa: 1, walletAddress: b.student.walletAddress!,
      issuerAddress: issuer2, term: 'Fall 2026', hashVerified: false, note: b.issuance.note, noteJson: '{}', network: 'testnet',
    }
    const three = await Promise.allSettled([
      issuances.approve({ ...base, requestHash: '1'.repeat(48) }),
      issuances.approve({ ...base, requestHash: '2'.repeat(48) }),
      issuances.approve({ ...base, requestHash: '3'.repeat(48) }),
    ])
    const won = three.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<{ asaId: number }>).value.asaId)
    const lost = three.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason)
    ok(won.length === 2 && new Set(won).size === 2 && won.every((x) => x === 9001 || x === 9002), 'two tokens, three concurrent approvals: two distinct tokens reserved', won.join(','))
    ok(lost.length === 1 && lost[0] instanceof AcademicError && lost[0].status === 409 && lost[0].message === 'No blank mC Token available; mint more first', 'the third concurrent approval → 409 (no blank mC Token)')
    const dup = await Promise.allSettled([
      issuances.approve({ ...base, requestHash: '1'.repeat(48) }),
    ])
    ok(dup[0].status === 'rejected' && (dup[0].reason as AcademicError).status === 409, 'approving the same request twice → 409')
    ok((await pg.rawQuery(`SELECT 1 AS one`)).rows.length === 1, 'connection still usable after the concurrent approvals')

    // --- Neon pool fails fast on an unresponsive host (config only; nothing connects) ---
    const cfg = neonPoolConfig(PLACEHOLDER_URL)
    ok(NEON_CONNECTION_TIMEOUT_MS === 5000 && cfg.connectionTimeoutMillis === 5000 && cfg.connectionString === PLACEHOLDER_URL, 'Neon pool config sets connectionTimeoutMillis = 5000')
    const neonPool = new Pool(cfg) as unknown as { options?: { connectionTimeoutMillis?: number }; end(): Promise<void> }
    ok(neonPool.options?.connectionTimeoutMillis === 5000, 'a Neon Pool built from that config carries the 5000 ms connect timeout')
    await neonPool.end()

    // --- Factory and getters pick Postgres when DATABASE_URL is set (lazy; no connection) ---
    resetPostgresSqlDbForTests()
    ok(createCatalogStore({ databaseUrl: PLACEHOLDER_URL }) instanceof AcademicStructureRepo, 'createCatalogStore(databaseUrl) returns the Postgres-backed catalog store')
    ok(createStudentStore({ databaseUrl: PLACEHOLDER_URL }) instanceof StudentRecordsRepo, 'createStudentStore(databaseUrl) returns the Postgres-backed student store')
    const savedUrl = process.env.DATABASE_URL
    try {
      process.env.DATABASE_URL = PLACEHOLDER_URL
      resetBadgeIssuanceStoreForTests()
      resetBlankMcTokenStoreForTests()
      ok(getBadgeIssuanceStore() instanceof BadgeIssuanceRepo, 'getBadgeIssuanceStore() no longer throws 501 when DATABASE_URL is set')
      ok(getBlankMcTokenStore() instanceof BlankMcTokenRepo, 'getBlankMcTokenStore() no longer throws 501 when DATABASE_URL is set')
    } finally {
      if (savedUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = savedUrl
      resetBadgeIssuanceStoreForTests()
      resetBlankMcTokenStoreForTests()
      resetPostgresSqlDbForTests()
    }

    await pg.close()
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
