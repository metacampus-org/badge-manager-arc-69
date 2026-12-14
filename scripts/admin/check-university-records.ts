/**
 * University sign-ups and transcripts (lib/university-records.ts): the same checks on every backend.
 *
 *   node --import tsx scripts/admin/check-university-records.ts                 # SQLite
 *   TEST_DB=pglite node --import tsx scripts/admin/check-university-records.ts  # embedded Postgres
 *   PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres \
 *     node --import tsx scripts/admin/check-university-records.ts               # real local Postgres
 *
 * PG_TEST_URL must point at localhost; the check creates and drops its own throwaway database.
 * Never reads DATABASE_URL. Fake data only (example.edu). No email is sent; nothing is signed.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import {
  UniversityRecordsRepo,
  PendingSignupExistsError,
  ensureUniversitySqliteSchema,
  importUniversityRecords,
  formatPendingEmailDuplicateSets,
  formatImportReport,
  IMPORT_REFUSED_PENDING_EMAIL_DUPLICATES,
} from '../../lib/university-records'
import { createPgSqlDbWithoutSchema } from '../../lib/storage/postgres'
import { sqliteSqlDb, singleConnectionPool } from '../../lib/storage/sql-db'
import { createPgSqlDb } from '../../lib/storage/postgres'
import { ensurePostgresSchema, readPostgresSchemaVersion, POSTGRES_SCHEMA_VERSION } from '../../lib/storage/postgres-schema'
import { isUniqueViolation, type SqlDb, type PgSqlDb } from '../../lib/storage/sql-db'
import { backendLabel, openTestDb } from './test-db'

const require = createRequire(import.meta.url)
const PG_URL = process.env.PG_TEST_URL || ''
let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
async function throwsMsg(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

async function openDb(): Promise<{ label: string; db: SqlDb; close: () => Promise<void> }> {
  if (PG_URL) {
    const u = new URL(PG_URL)
    if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) throw new Error('PG_TEST_URL must point at localhost')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { Pool } = require('pg') as { Pool: new (cfg: { connectionString: string; max?: number }) => any }
    const name = `mc_univ_${process.pid}_${Date.now()}`
    const admin = new Pool({ connectionString: PG_URL })
    await admin.query(`CREATE DATABASE ${name}`)
    await admin.end()
    u.pathname = `/${name}`
    const pool = new Pool({ connectionString: u.toString(), max: 12 })
    const db = createPgSqlDb(pool)
    await ensurePostgresSchema(db)
    return {
      label: `Postgres ${(await pool.query('SHOW server_version')).rows[0].server_version} (localhost, real server)`,
      db,
      close: async () => {
        await pool.end()
        const a = new Pool({ connectionString: PG_URL })
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
        await a.end()
      },
    }
  }
  const t = await openTestDb(mkdtempSync(join(tmpdir(), 'mc-univ-')))
  return { label: backendLabel(), db: t.db, close: () => t.close() }
}

const signup = (n: number, extra: Record<string, unknown> = {}) => ({
  walletAddress: null,
  institutionName: `Demo University ${n}`,
  contactName: 'Alex Demo',
  contactTitle: 'Registrar',
  contactEmail: `registrar${n}@example.edu`,
  contactPhone: '555-0100',
  institutionWebsite: 'https://example.edu',
  verificationDocuments: ['doc-a.pdf', 'dóc-é.pdf'],
  ...extra,
})
const course = (n: number) => ({ name: `Course ${n}`, grade: 'A', date: '2026-01-01' })

async function main() {
  const { label, db, close } = await openDb()
  console.log(`backend: ${label}`)
  const repo = new UniversityRecordsRepo(db)

  // ---- sign-ups -----------------------------------------------------------------
  const id1 = await repo.createSignupRequest(signup(1))
  ok(typeof id1 === 'number' && id1 > 0, 'createSignupRequest returns a numeric id', String(id1))
  const got = (await repo.getSignupRequest(id1))!
  ok(got.id === id1 && typeof got.id === 'number' && got.status === 'pending' && got.institutionName === 'Demo University 1', 'getSignupRequest returns the stored record with a numeric id')
  ok(JSON.stringify(got.verificationDocuments) === '["doc-a.pdf","dóc-é.pdf"]' && got.walletAddress === null && got.contactName === 'Alex Demo' && got.contactPhone === '555-0100', 'documents (JSON, non-ASCII) and contact fields round-trip')
  ok(got.reviewedAt === null && typeof got.submittedAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(got.submittedAt), 'submittedAt is an ISO string; review fields are null')
  const noDocs = await repo.createSignupRequest(signup(2, { verificationDocuments: undefined, contactName: undefined, walletAddress: 'WALLETX' }))
  const g2 = (await repo.getSignupRequest(noDocs))!
  ok(g2.verificationDocuments === undefined && g2.contactName === null && g2.walletAddress === 'WALLETX', 'missing documents read back as undefined, missing optional fields as null')
  ok((await repo.getSignupRequest(999999)) === null, 'unknown sign-up id → null')
  ok((await throwsMsg(() => repo.getSignupRequest(0))) === 'Valid signup request ID is required', 'sign-up id 0 → "Valid signup request ID is required"')
  ok((await throwsMsg(() => repo.createSignupRequest(signup(3, { institutionName: '' })))) === 'Institution name is required', 'validation: institution name')
  ok((await throwsMsg(() => repo.createSignupRequest(signup(3, { contactEmail: 'a@gmail.com' })))) !== null, 'validation: non-.edu email refused')
  ok((await throwsMsg(() => repo.createSignupRequest(signup(3, { institutionWebsite: 'ftp://example.edu' })))) === 'Invalid website URL format', 'validation: website protocol')
  ok((await repo.getSignupsByEmail(' REGISTRAR1@EXAMPLE.EDU ')).map((s) => s.id).join() === String(id1), 'getSignupsByEmail is case-insensitive and trims')
  ok((await repo.getSignupsByWallet('WALLETX')).length === 1, 'getSignupsByWallet')
  const all = await repo.getPendingSignups()
  ok(all.length === 2 && all[0].id === noDocs, 'getPendingSignups lists all, newest first (ties by id)', all.map((s) => s.id).join())
  ok((await repo.getPendingSignups('approved')).length === 0 && (await repo.getPendingSignups('pending')).length === 2, 'status filter')

  ok((await throwsMsg(() => repo.updateSignupStatus(id1, 'rejected', 'admin@example.edu'))) === 'Rejection reason is required when rejecting a request', 'reject needs a reason')
  ok((await throwsMsg(() => repo.updateSignupStatus(999999, 'approved', 'admin@example.edu'))) === 'Signup request not found with ID: 999999', 'unknown id on update')
  await repo.updateSignupStatus(id1, 'approved', 'admin@example.edu')
  const appr = (await repo.getSignupRequest(id1))!
  ok(appr.status === 'approved' && appr.reviewedBy === 'admin@example.edu' && typeof appr.reviewedAt === 'string' && appr.rejectionReason === null, 'approve stores reviewer and time')
  ok((await throwsMsg(() => repo.updateSignupStatus(id1, 'rejected', 'x', 'late'))) === 'Cannot update signup request that is already approved', 'second review → "already approved"')
  await repo.updateSignupStatus(noDocs, 'rejected', 'admin@example.edu', 'Not accredited')
  ok((await repo.getSignupRequest(noDocs))!.rejectionReason === 'Not accredited', 'reject stores the reason')
  ok((await repo.getPendingSignups('approved')).length === 1 && (await repo.getPendingSignups('rejected')).length === 1, 'status filter after review')

  // Concurrent approve and reject of one pending sign-up: exactly one wins.
  const race = await repo.createSignupRequest(signup(4))
  const rs = await Promise.allSettled([
    repo.updateSignupStatus(race, 'approved', 'a@example.edu'),
    repo.updateSignupStatus(race, 'rejected', 'b@example.edu', 'no'),
    repo.updateSignupStatus(race, 'approved', 'c@example.edu'),
    repo.updateSignupStatus(race, 'rejected', 'd@example.edu', 'no'),
  ])
  const won = rs.filter((r) => r.status === 'fulfilled').length
  const lost = rs.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => String(r.reason?.message))
  ok(won === 1 && lost.every((m) => /^Cannot update signup request that is already (approved|rejected)$/.test(m)), 'concurrent reviews: one wins, the rest get "already reviewed"', `${won} won; ${lost.join(' | ')}`)

  // Concurrent sign-ups all get distinct ids.
  const ids = await Promise.all(Array.from({ length: 8 }, (_, i) => repo.createSignupRequest(signup(100 + i))))
  ok(new Set(ids).size === 8 && ids.every((n) => typeof n === 'number'), '8 concurrent sign-ups get 8 distinct numeric ids')

  // ---- transcripts --------------------------------------------------------------
  const t1 = await repo.createTranscript({ studentAddress: 'STUDENT1', universityAddress: 'UNI1', courses: [course(1)] })
  const expectHash = createHash('sha256').update(JSON.stringify({ studentAddress: 'STUDENT1', universityAddress: 'UNI1', courses: [course(1)] })).digest('hex')
  ok(typeof t1.id === 'number' && t1.hash === expectHash && t1.createdAt === t1.updatedAt, 'createTranscript: numeric id, SHA-256 hash of {student, university, courses}')
  const g = (await repo.getTranscript('STUDENT1'))!
  ok(g.id === t1.id && g.hash === expectHash && JSON.stringify(g.courses) === JSON.stringify([course(1)]) && g.ipfs_cid === null, 'getTranscript round-trips courses (JSON) and hash')
  ok((await repo.getTranscript('NOBODY')) === null, 'unknown student → null')
  ok((await throwsMsg(() => repo.createTranscript({ studentAddress: 'STUDENT1', universityAddress: 'UNI1', courses: [course(2)] }))) === 'Transcript already exists for student address: STUDENT1', 'duplicate student → "Transcript already exists…" (unique violation mapped)')
  ok((await throwsMsg(() => repo.createTranscript({ studentAddress: 'S2', universityAddress: 'U', courses: [{ name: 'x', grade: '', date: 'd' }] }))) === 'Course at index 0 is missing required fields (name, grade, date)', 'validation: course fields')
  const t1b = await repo.addCourse('STUDENT1', course(2))
  ok(t1b.courses.length === 2 && t1b.hash !== expectHash && t1b.id === t1.id, 'addCourse appends and re-hashes')
  ok((await throwsMsg(() => repo.addCourse('NOBODY', course(1)))) === 'Transcript not found for student address: NOBODY', 'addCourse on a missing transcript')
  const upd = await repo.updateTranscript('STUDENT1', { ipfs_cid: 'bafy-demo' })
  ok(upd.ipfs_cid === 'bafy-demo' && (await repo.getTranscript('STUDENT1'))!.ipfs_cid === 'bafy-demo', 'updateTranscript stores ipfs_cid')

  // Concurrent addCourse: no lost updates (row lock on Postgres, write lock on SQLite).
  await repo.createTranscript({ studentAddress: 'STUDENT2', universityAddress: 'UNI1', courses: [course(0)] })
  await Promise.all(Array.from({ length: 8 }, (_, i) => repo.addCourse('STUDENT2', course(10 + i))))
  const s2 = (await repo.getTranscript('STUDENT2'))!
  ok(s2.courses.length === 9 && new Set(s2.courses.map((c) => c.name)).size === 9, '8 concurrent addCourse calls: all 9 courses kept (no lost update)')
  // Concurrent create of the same student: one wins, the rest are "already exists".
  const cr = await Promise.allSettled(Array.from({ length: 6 }, () => repo.createTranscript({ studentAddress: 'STUDENT3', universityAddress: 'U', courses: [course(1)] })))
  ok(cr.filter((r) => r.status === 'fulfilled').length === 1 && cr.filter((r): r is PromiseRejectedResult => r.status === 'rejected').every((r) => /^Transcript already exists for student address: STUDENT3$/.test(String(r.reason?.message))), '6 concurrent creates for one student: one wins, the rest get the unique-violation message')

  const firstPending = await repo.createSignupRequest(signup(200, { contactEmail: 'same@example.edu' }))
  const secondMsg = await throwsMsg(() => repo.createSignupRequest(signup(201, { contactEmail: 'SAME@example.edu' })))
  ok(secondMsg === 'A pending signup request already exists for this .edu email address', 'second pending sign-up for the same email is refused')
  try {
    await repo.createSignupRequest(signup(201, { contactEmail: 'same@example.edu' }))
    ok(false, 'duplicate pending should throw PendingSignupExistsError')
  } catch (e) {
    ok(e instanceof PendingSignupExistsError && e.existingRequestId === firstPending, 'PendingSignupExistsError carries existingRequestId')
  }
  await repo.updateSignupStatus(firstPending, 'approved', 'admin@example.edu')
  const afterApprove = await repo.createSignupRequest(signup(202, { contactEmail: 'same@example.edu' }))
  ok(afterApprove !== firstPending && (await repo.getSignupRequest(afterApprove))!.status === 'pending', 'after approve, a new pending sign-up for the same email is allowed')

  const stats = await repo.getStats()
  ok(stats.transcripts === 3 && stats.signups === 13 && stats.pendingSignups === 9, 'getStats', JSON.stringify(stats))

  // ---- import from an existing SQLite database -------------------------------------
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  const work = mkdtempSync(join(tmpdir(), 'mc-univ-src-'))
  const src: Database.Database = new Database(join(work, 'old.db'))
  // An older-schema source: walletAddress NOT NULL and no contact columns, plus one row a stricter target refuses.
  src.exec(`
    CREATE TABLE transcripts (id INTEGER PRIMARY KEY AUTOINCREMENT, studentAddress TEXT UNIQUE NOT NULL, universityAddress TEXT NOT NULL,
      courses TEXT NOT NULL, hash TEXT NOT NULL, ipfs_cid TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE university_signups (id INTEGER PRIMARY KEY AUTOINCREMENT, walletAddress TEXT, institutionName TEXT,
      contactEmail TEXT NOT NULL, institutionWebsite TEXT NOT NULL, verificationDocuments TEXT, status TEXT NOT NULL DEFAULT 'pending',
      submittedAt TEXT NOT NULL, reviewedAt TEXT, reviewedBy TEXT, rejectionReason TEXT);
  `)
  const insSignup = src.prepare(`INSERT INTO university_signups (id, walletAddress, institutionName, contactEmail, institutionWebsite, verificationDocuments, status, submittedAt)
    VALUES (?, ?, ?, ?, 'https://old.example.edu', ?, ?, '2026-01-01T00:00:00.000Z')`)
  insSignup.run(5000, null, 'Old University A', 'a@old.example.edu', '["x.pdf"]', 'approved')
  insSignup.run(5001, 'OLDWALLET', 'Old University B', 'b@old.example.edu', null, 'pending')
  insSignup.run(5002, null, null, 'bad@old.example.edu', null, 'pending') // institutionName NULL: refused by NOT NULL
  src.prepare(`INSERT INTO transcripts VALUES (?, ?, 'OLDUNI', '[{"name":"Math","grade":"B","date":"2025-05-05"}]', 'h-old', NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`).run(7000, 'OLDSTUDENT')
  src.prepare(`INSERT INTO transcripts VALUES (?, 'STUDENT1', 'OLDUNI', '[]', 'h-dup', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(7001) // same address as an existing row

  const dry = await importUniversityRecords(db, src, { dryRun: true })
  ok(dry.dryRun && dry.signups.read === 3 && dry.transcripts.read === 2 && (await repo.getSignupRequest(5000)) === null, 'import dry run: reports counts, writes nothing', JSON.stringify({ s: dry.signups, t: dry.transcripts }))
  ok(dry.transcripts.inserted === 1 && dry.transcripts.conflicts === 1 && dry.conflicts.some((c) => /transcripts id 7001: studentAddress already held by id /.test(c) && !/@/.test(c) && !/STUDENT1/.test(c)), 'dry run reports a studentAddress conflict by id, no PII')
  const imp = await importUniversityRecords(db, src)
  ok(imp.signups.inserted === 2 && imp.signups.failed === 1 && imp.signups.skipped === 0, 'import: 2 sign-ups inserted, the bad row reported (savepoint per row), none lost', JSON.stringify(imp.signups))
  ok(imp.transcripts.inserted === 1 && imp.transcripts.conflicts === 1 && imp.transcripts.failed === 0 && imp.conflicts.some((c) => /transcripts id 7001/.test(c)), 'import: 1 transcript inserted, the existing student address is a conflict (not overwritten)', JSON.stringify({ t: imp.transcripts, c: imp.conflicts }))
  ok(imp.failures.length === 1 && /university_signups id 5002/.test(imp.failures[0]), 'import: the failure names the table and id only')
  const old = (await repo.getSignupRequest(5000))!
  ok(old.institutionName === 'Old University A' && old.status === 'approved' && old.contactName === null && JSON.stringify(old.verificationDocuments) === '["x.pdf"]', 'import keeps ids and fields; missing contact columns become null')
  ok((await repo.getTranscript('OLDSTUDENT'))!.id === 7000 && (await repo.getTranscript('STUDENT1'))!.hash !== 'h-dup', 'import keeps transcript ids and never overwrites an existing student')
  const again = await importUniversityRecords(db, src)
  ok(again.signups.inserted === 0 && again.signups.skipped === 2 && again.signups.failed === 1 && again.transcripts.inserted === 0 && again.transcripts.skipped === 1 && again.transcripts.conflicts === 1, 're-running the import is idempotent (identical rows skipped, the studentAddress clash stays a conflict)', JSON.stringify({ s: again.signups, t: again.transcripts }))
  const nextId = await repo.createSignupRequest(signup(900))
  ok(nextId > 5001, 'new sign-ups get ids after the imported ones (sequence advanced)', String(nextId))

  // Same-id content conflict: do not overwrite, name the fields, no values.
  const clashSrc: Database.Database = new Database(join(work, 'clash.db'))
  clashSrc.exec(`CREATE TABLE university_signups (id INTEGER PRIMARY KEY, walletAddress TEXT, institutionName TEXT, contactEmail TEXT, institutionWebsite TEXT, verificationDocuments TEXT, status TEXT, submittedAt TEXT, reviewedAt TEXT, reviewedBy TEXT, rejectionReason TEXT, contactName TEXT, contactTitle TEXT, contactPhone TEXT);
    CREATE TABLE transcripts (id INTEGER PRIMARY KEY, studentAddress TEXT, universityAddress TEXT, courses TEXT, hash TEXT, ipfs_cid TEXT, createdAt TEXT, updatedAt TEXT);`)
  clashSrc.prepare(`INSERT INTO university_signups (id, institutionName, contactEmail, institutionWebsite, status, submittedAt) VALUES (5000, 'Different Name', 'a@old.example.edu', 'https://old.example.edu', 'approved', '2026-01-01T00:00:00.000Z')`).run()
  const clashDry = await importUniversityRecords(db, clashSrc, { dryRun: true })
  ok(clashDry.signups.conflicts === 1 && clashDry.conflicts.some((c) => /university_signups id 5000: fields differ \((?:[a-zA-Z]+, )*institutionName/.test(c)) && !/Different Name/.test(clashDry.conflicts.join(' ')) && !/a@old/.test(clashDry.conflicts.join(' ')), 'dry run reports a same-id content conflict by field names, no PII', clashDry.conflicts.join(' | '))
  const beforeName = (await repo.getSignupRequest(5000))!.institutionName
  const clashImp = await importUniversityRecords(db, clashSrc)
  ok(clashImp.signups.conflicts === 1 && (await repo.getSignupRequest(5000))!.institutionName === beforeName, 'real import does not overwrite a conflicting same-id row')
  clashSrc.close()

  // --dry-run against a target with no tables: would-create, no schema written.
  const emptyFile = join(work, 'empty-target.db')
  const emptyRaw: Database.Database = new Database(emptyFile)
  const emptyDb = sqliteSqlDb(emptyRaw)
  const would = await importUniversityRecords(emptyDb, src, { dryRun: true })
  ok(!!(would.wouldCreate?.university_signups && would.wouldCreate?.transcripts && would.signups.inserted === 3 && would.transcripts.inserted === 2), 'dry run on a missing schema reports would-create and would-insert', JSON.stringify(would.wouldCreate))
  const emptyTables = (emptyRaw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name)
  ok(emptyTables.length === 0, 'dry run does not create SQLite tables', emptyTables.join(','))
  emptyRaw.close()

  if (db.dialect === 'postgres') {
    const { PGlite } = await import('@electric-sql/pglite')
    const barePg = new PGlite()
    const bareDb = createPgSqlDbWithoutSchema(singleConnectionPool(barePg))
    const wouldPg = await importUniversityRecords(bareDb, src, { dryRun: true })
    ok(!!(wouldPg.wouldCreate?.university_signups && wouldPg.wouldCreate?.transcripts), 'dry run on an unmigrated Postgres reports would-create')
    ok((await readPostgresSchemaVersion(bareDb)) === 0, 'dry run does not create schema_version or run migrations on Postgres')
    const bareTables = (await bareDb.rawQuery(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows
    ok(bareTables.length === 0, 'dry run creates no Postgres tables', bareTables.map((r) => String(r.tablename)).join(','))
    await bareDb.close()
  }

  // Pending-email duplicate sets: source and target, ids only, no emails. The target is a
  // SQLite file without the unique index, so the rows can exist (the v5-style leftover case).
  const dupWork = mkdtempSync(join(tmpdir(), 'mc-univ-dups-'))
  const dupSrc: Database.Database = new Database(join(dupWork, 'src.db'))
  const dupTgtRaw: Database.Database = new Database(join(dupWork, 'tgt.db'))
  const signupDDL = `CREATE TABLE university_signups (id INTEGER PRIMARY KEY, walletAddress TEXT, institutionName TEXT, contactName TEXT, contactTitle TEXT, contactEmail TEXT, contactPhone TEXT, institutionWebsite TEXT, verificationDocuments TEXT, status TEXT, submittedAt TEXT, reviewedAt TEXT, reviewedBy TEXT, rejectionReason TEXT);
    CREATE TABLE transcripts (id INTEGER PRIMARY KEY, studentAddress TEXT, universityAddress TEXT, courses TEXT, hash TEXT, ipfs_cid TEXT, createdAt TEXT, updatedAt TEXT);`
  dupSrc.exec(signupDDL)
  dupTgtRaw.exec(signupDDL)
  const put = (dbx: Database.Database, id: number, email: string) =>
    dbx.prepare(`INSERT INTO university_signups (id, institutionName, contactEmail, institutionWebsite, status, submittedAt) VALUES (?, 'U', ?, 'https://example.edu', 'pending', '2026-01-01T00:00:00.000Z')`).run(id, email)
  put(dupSrc, 11, 'one@example.edu')
  put(dupSrc, 12, 'ONE@example.edu')
  put(dupSrc, 20, 'two@example.edu')
  put(dupSrc, 21, 'two@example.edu')
  put(dupSrc, 22, 'two@example.edu')
  put(dupTgtRaw, 3, 'tgt@example.edu')
  put(dupTgtRaw, 4, 'TGT@example.edu')
  put(dupTgtRaw, 7, 'other@example.edu')
  put(dupTgtRaw, 8, 'other@example.edu')
  put(dupTgtRaw, 9, 'other@example.edu')
  const dupDry = await importUniversityRecords(sqliteSqlDb(dupTgtRaw), dupSrc, { dryRun: true })
  ok(
    JSON.stringify(dupDry.pendingEmailDuplicates.source) === JSON.stringify([[11, 12], [20, 21, 22]]) &&
      JSON.stringify(dupDry.pendingEmailDuplicates.target) === JSON.stringify([[3, 4], [7, 8, 9]]),
    'dry run reports pending-email duplicate sets from source and target as grouped ids',
    JSON.stringify(dupDry.pendingEmailDuplicates)
  )
  const dupText = `${formatPendingEmailDuplicateSets(dupDry.pendingEmailDuplicates.source)} ${formatPendingEmailDuplicateSets(dupDry.pendingEmailDuplicates.target ?? [])} ${JSON.stringify(dupDry)}`
  ok(!/@/.test(dupText) && !/example\.edu/.test(dupText), 'duplicate-set reporting never includes emails')
  ok((dupTgtRaw.prepare('SELECT COUNT(*) AS n FROM university_signups').get() as { n: number }).n === 5, 'dry run does not alter target duplicate rows')
  // Real import must refuse to write when those sets exist.
  const refused = await importUniversityRecords(sqliteSqlDb(dupTgtRaw), dupSrc)
  ok(refused.signups.inserted === 0 && refused.pendingEmailDuplicates.source.length === 2 && (dupTgtRaw.prepare('SELECT COUNT(*) AS n FROM university_signups').get() as { n: number }).n === 5, 'import writes nothing when pending-email duplicate sets exist')
  // The CLI prints the dry-run *preview* (counts of what would happen) as a refused real import.
  const refuseLines = formatImportReport(dupDry, { refused: true })
  const dryLines = formatImportReport(dupDry, { dryRun: true })
  const realLines = formatImportReport(imp, {})
  ok(
    refuseLines.every((l) => !l.includes('DRY RUN:')) &&
      refuseLines.some((l) => l === 'pending-email duplicate set(s) in the source: ids 11, 12; 20, 21, 22') &&
      refuseLines.some((l) => l === 'pending-email duplicate set(s) in the target: ids 3, 4; 7, 8, 9') &&
      refuseLines.some((l) => /"would insert":/.test(l)) &&
      refuseLines.some((l) => /"would skip":/.test(l)) &&
      refuseLines.every((l) => !/"inserted"/.test(l) && !/"skipped"/.test(l)) &&
      !IMPORT_REFUSED_PENDING_EMAIL_DUPLICATES.includes('DRY RUN:'),
    'a refused real import preview says "would insert" / "would skip", has no DRY RUN: prefix, and names only ids',
    refuseLines.join('\n')
  )
  ok(
    dryLines.every((l) => l.startsWith('DRY RUN: ')) &&
      dryLines.some((l) => /"inserted":/.test(l) && /"skipped":/.test(l)) &&
      dryLines.every((l) => !/"would insert"/.test(l) && !/"would skip"/.test(l)) &&
      dryLines.some((l) => l.includes('pending-email duplicate set(s) in the source')),
    '--dry-run keeps the DRY RUN: prefix and the current "inserted" / "skipped" wording'
  )
  ok(
    realLines.some((l) => /"inserted":/.test(l) && /"skipped":/.test(l)) &&
      realLines.every((l) => !l.includes('DRY RUN:') && !/"would insert"/.test(l) && !/"would skip"/.test(l)),
    'a real import that ran keeps saying "inserted" / "skipped"'
  )

  // ensureUniversitySqliteSchema fails loudly on existing duplicates, deletes nothing, skips no index by deleting rows.
  const beforeIds = (dupTgtRaw.prepare('SELECT id FROM university_signups ORDER BY id').all() as Array<{ id: number }>).map((r) => r.id)
  const msg = await throwsMsg(async () => {
    ensureUniversitySqliteSchema(dupTgtRaw)
  })
  const afterIds = (dupTgtRaw.prepare('SELECT id FROM university_signups ORDER BY id').all() as Array<{ id: number }>).map((r) => r.id)
  ok(
    !!msg && /2 duplicate set/.test(msg) && /ids 3, 4; 7, 8, 9/.test(msg) && !/@/.test(msg) && !/example\.edu/.test(msg),
    'ensureUniversitySqliteSchema throws with grouped row ids and no emails',
    String(msg)
  )
  ok(JSON.stringify(afterIds) === JSON.stringify(beforeIds), 'the failed unique-index migration does not delete or alter rows')
  const idxRow = dupTgtRaw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'ux_signups_pending_email'`).get()
  ok(!idxRow, 'the unique index is not created when duplicates exist')

  dupSrc.close()
  dupTgtRaw.close()
  rmSync(dupWork, { recursive: true, force: true })
  src.close()
  rmSync(work, { recursive: true, force: true })

  // ---- Postgres-only ----------------------------------------------------------------
  if (db.dialect === 'postgres') {
    const pg = db as PgSqlDb
    ok((await readPostgresSchemaVersion(pg)) === POSTGRES_SCHEMA_VERSION && POSTGRES_SCHEMA_VERSION === 10, 'schema_version is 10')
    await ensurePostgresSchema(pg)
    ok((await readPostgresSchemaVersion(pg)) === 10, 'ensurePostgresSchema stays idempotent with the new tables')
    let code = ''
    try {
      await pg.run(`INSERT INTO transcripts (studentAddress, universityAddress, courses, hash, createdAt, updatedAt) VALUES ('STUDENT1', 'U', '[]', 'h', 'n', 'n')`)
    } catch (e) {
      code = (e as { code?: string }).code ?? ''
      ok(isUniqueViolation(e) && code === '23505', 'a duplicate student address raises Postgres 23505 (mapped to the "already exists" message)')
    }
    const tables = (await pg.rawQuery(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows.map((r) => String(r.tablename))
    ok(tables.includes('transcripts') && tables.includes('university_signups'), 'transcripts and university_signups tables exist')
    const idxDef = String((await pg.rawQuery(`SELECT indexdef FROM pg_indexes WHERE indexname = 'ux_signups_pending_email'`)).rows[0]?.indexdef ?? '')
    ok(/lower\(contactemail\)/i.test(idxDef) && /status = 'pending'/.test(idxDef), 'ux_signups_pending_email is a partial unique index on lower(contactEmail)')

    // v5 leftover: index missing, duplicate pending rows already in the table. Migration must fail loud and change nothing.
    await pg.rawQuery('DROP INDEX IF EXISTS ux_signups_pending_email')
    await pg.rawQuery(`UPDATE schema_version SET version = 5, updatedAt = ? WHERE id = 1`, [new Date().toISOString()])
    await pg.run(
      `INSERT INTO university_signups (id, institutionName, contactEmail, institutionWebsite, status, submittedAt) VALUES
        (9001, 'U', 'dup-a@example.edu', 'https://example.edu', 'pending', 'n'),
        (9002, 'U', 'DUP-A@example.edu', 'https://example.edu', 'pending', 'n'),
        (9010, 'U', 'dup-b@example.edu', 'https://example.edu', 'pending', 'n'),
        (9011, 'U', 'dup-b@example.edu', 'https://example.edu', 'pending', 'n'),
        (9012, 'U', 'dup-b@example.edu', 'https://example.edu', 'pending', 'n')`
    )
    const beforeCount = Number((await pg.get<{ n: number }>(`SELECT CAST(COUNT(*) AS INTEGER) AS n FROM university_signups WHERE id >= 9001`))?.n)
    let migrateMsg = ''
    try {
      await ensurePostgresSchema(pg)
    } catch (e) {
      migrateMsg = e instanceof Error ? e.message : String(e)
    }
    ok(
      /2 duplicate set/.test(migrateMsg) && /ids 9001, 9002; 9010, 9011, 9012/.test(migrateMsg) && !/@/.test(migrateMsg) && !/dup-a/i.test(migrateMsg) && !/dup-b/i.test(migrateMsg),
      'ensurePostgresSchema throws with grouped row ids and no emails when pending duplicates already exist',
      migrateMsg
    )
    ok((await readPostgresSchemaVersion(pg)) === 5, 'a failed unique-index migration leaves schema_version unchanged')
    ok(!(await pg.rawQuery(`SELECT indexname FROM pg_indexes WHERE indexname = 'ux_signups_pending_email'`)).rows[0], 'the unique index is not created when duplicates exist')
    const afterRows = (await pg.all<{ id: number }>(`SELECT id FROM university_signups WHERE id >= 9001 ORDER BY id`)).map((r) => r.id)
    ok(beforeCount === 5 && JSON.stringify(afterRows) === '[9001,9002,9010,9011,9012]', 'the failed migration deletes or alters no pending rows')
    await pg.run(`DELETE FROM university_signups WHERE id >= 9001`)
    await ensurePostgresSchema(pg)
    ok((await readPostgresSchemaVersion(pg)) === 10, 'after the duplicates are gone, ensurePostgresSchema reaches version 10')
    ok(!!(await pg.rawQuery(`SELECT indexname FROM pg_indexes WHERE indexname = 'ux_signups_pending_email'`)).rows[0], 'the unique index is created once duplicates are gone')
  }

  await close()
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
