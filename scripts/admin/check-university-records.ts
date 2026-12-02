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
import { UniversityRecordsRepo, ensureUniversitySqliteSchema, importUniversityRecords } from '../../lib/university-records'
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

  const stats = await repo.getStats()
  ok(stats.transcripts === 3 && stats.signups === 11 && stats.pendingSignups === 8, 'getStats', JSON.stringify(stats))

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
  const imp = await importUniversityRecords(db, src)
  ok(imp.signups.inserted === 2 && imp.signups.failed === 1 && imp.signups.skipped === 0, 'import: 2 sign-ups inserted, the bad row reported (savepoint per row), none lost', JSON.stringify(imp.signups))
  ok(imp.transcripts.inserted === 1 && imp.transcripts.skipped === 1 && imp.transcripts.failed === 0, 'import: 1 transcript inserted, the duplicate student address skipped', JSON.stringify(imp.transcripts))
  ok(imp.failures.length === 1 && /university_signups id 5002/.test(imp.failures[0]), 'import: the failure names the table and id only')
  const old = (await repo.getSignupRequest(5000))!
  ok(old.institutionName === 'Old University A' && old.status === 'approved' && old.contactName === null && JSON.stringify(old.verificationDocuments) === '["x.pdf"]', 'import keeps ids and fields; missing contact columns become null')
  ok((await repo.getTranscript('OLDSTUDENT'))!.id === 7000 && (await repo.getTranscript('STUDENT1'))!.hash !== 'h-dup', 'import keeps transcript ids and never overwrites an existing student')
  const again = await importUniversityRecords(db, src)
  ok(again.signups.inserted === 0 && again.signups.skipped === 2 && again.signups.failed === 1 && again.transcripts.inserted === 0 && again.transcripts.skipped === 2, 're-running the import is idempotent (nothing new inserted)', JSON.stringify({ s: again.signups, t: again.transcripts }))
  const nextId = await repo.createSignupRequest(signup(900))
  ok(nextId > 5001, 'new sign-ups get ids after the imported ones (sequence advanced)', String(nextId))
  src.close()
  rmSync(work, { recursive: true, force: true })

  // ---- Postgres-only ----------------------------------------------------------------
  if (db.dialect === 'postgres') {
    const pg = db as PgSqlDb
    ok((await readPostgresSchemaVersion(pg)) === POSTGRES_SCHEMA_VERSION && POSTGRES_SCHEMA_VERSION === 5, 'schema_version is 5')
    await ensurePostgresSchema(pg)
    ok((await readPostgresSchemaVersion(pg)) === 5, 'ensurePostgresSchema stays idempotent with the new tables')
    let code = ''
    try {
      await pg.run(`INSERT INTO transcripts (studentAddress, universityAddress, courses, hash, createdAt, updatedAt) VALUES ('STUDENT1', 'U', '[]', 'h', 'n', 'n')`)
    } catch (e) {
      code = (e as { code?: string }).code ?? ''
      ok(isUniqueViolation(e) && code === '23505', 'a duplicate student address raises Postgres 23505 (mapped to the "already exists" message)')
    }
    const tables = (await pg.rawQuery(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows.map((r) => String(r.tablename))
    ok(tables.includes('transcripts') && tables.includes('university_signups'), 'transcripts and university_signups tables exist')
  }

  await close()
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
