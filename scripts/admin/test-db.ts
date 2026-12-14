/**
 * Test database for the store checks. Same checks, two backends:
 *
 *   TEST_DB unset / sqlite → a temp better-sqlite3 file (the default, as before)
 *   TEST_DB=pglite         → an in-process embedded Postgres (@electric-sql/pglite, in memory)
 *
 * Never connects to a remote database and never reads DATABASE_URL.
 */
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type BetterSqlite3 from 'better-sqlite3'
import { ensureAcademicSchema } from '../../lib/academic-structure'
import { sqliteSqlDb, singleConnectionPool, type SqlDb, type PgSqlDb } from '../../lib/storage/sql-db'
import { createPgSqlDb } from '../../lib/storage/postgres'
import { ensurePostgresSchema, readPostgresSchemaVersion, POSTGRES_SCHEMA_VERSION } from '../../lib/storage/postgres-schema'
import { ACADEMIC_SCHEMA_VERSION } from '../../lib/academic-structure'
import { ensureUniversitySqliteSchema } from '../../lib/university-records'

const require = createRequire(import.meta.url)

export type TestBackend = 'sqlite' | 'pglite'

export const TEST_BACKEND: TestBackend = (process.env.TEST_DB || '').trim().toLowerCase() === 'pglite' ? 'pglite' : 'sqlite'

export interface TestDb {
  backend: TestBackend
  /** Pass to the repositories (AcademicStructureRepo, StudentRecordsRepo, BadgeIssuanceRepo, BadgeRequestRepo). */
  db: SqlDb
  /** better-sqlite3 handle (SQLite backend only). */
  raw: BetterSqlite3.Database | null
  /** PRAGMA user_version on SQLite; schema_version.version on Postgres. */
  schemaVersion(): Promise<number>
  tables(): Promise<string[]>
  columns(table: string): Promise<string[]>
  count(table: string, where?: string): Promise<number>
  close(): Promise<void>
}

/** Schema version a fresh test DB records: SQLite PRAGMA user_version 9, Postgres schema_version 11 (both add treasury_auth_sessions.purpose and .failure on top of treasury_auth_sessions on top of the campus Treasury address and its audit table). */
export const EXPECTED_SCHEMA_VERSION: number = TEST_BACKEND === 'pglite' ? POSTGRES_SCHEMA_VERSION : ACADEMIC_SCHEMA_VERSION

export function backendLabel(): string {
  return TEST_BACKEND === 'pglite' ? 'Postgres (PGlite, embedded)' : 'SQLite'
}

export async function openTestDb(work: string, file = 'metacampus.db'): Promise<TestDb> {
  if (TEST_BACKEND === 'pglite') return openPglite()
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  const raw = new Database(join(work, file))
  ensureAcademicSchema(raw)
  ensureUniversitySqliteSchema(raw)
  const db = sqliteSqlDb(raw)
  return {
    backend: 'sqlite',
    db,
    raw,
    async schemaVersion() {
      return Number(raw.pragma('user_version', { simple: true }))
    },
    async tables() {
      return (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name)
    },
    async columns(table) {
      return (raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
    },
    async count(table, where) {
      const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`)
      return Number(row?.n ?? 0)
    },
    async close() {
      raw.close()
    },
  }
}

/** Lower-case Postgres name → the camelCase name the stores use. */
const CAMEL = new Map(
  [
    'campusId', 'departmentId', 'createdAt', 'updatedAt', 'archivedAt', 'studentId', 'studentHash', 'walletAddress',
    'linkedAt', 'studentRowId', 'amountMicroAlgos', 'queuedAt', 'queuedBy', 'paymentJson', 'asaId', 'issuerAddress',
    'issuanceId', 'chainVerified', 'recordedAt', 'recordedBy', 'requestHash', 'courseId', 'sessionAsa', 'hashVerified',
    'noteJson', 'sealJson', 'approvedAt', 'approvedBy', 'sealTxId', 'sealedAt', 'sealedBy', 'sealChainVerified',
    'releasedAt', 'releasedBy', 'requestedAt', 'requestedBy', 'walletVerifiedAt', 'verifiedBy',
    'treasuryAddress', 'oldAddress', 'newAddress', 'changedBy', 'changedAt', 'adminTokenHash', 'expiresAt',
  ].map((c) => [c.toLowerCase(), c])
)

async function openPglite(): Promise<TestDb> {
  const { PGlite } = await import('@electric-sql/pglite')
  const pg = new PGlite()
  const db: PgSqlDb = createPgSqlDb(singleConnectionPool(pg))
  await ensurePostgresSchema(db)
  return {
    backend: 'pglite',
    db,
    raw: null,
    async schemaVersion() {
      return readPostgresSchemaVersion(db)
    },
    async tables() {
      const r = await db.rawQuery(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)
      return r.rows.map((x) => String(x.tablename))
    },
    async columns(table) {
      const r = await db.rawQuery(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position`,
        [table]
      )
      return r.rows.map((x) => CAMEL.get(String(x.column_name)) ?? String(x.column_name))
    },
    async count(table, where) {
      const row = await db.get<{ n: number }>(`SELECT CAST(COUNT(*) AS INTEGER) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`)
      return Number(row?.n ?? 0)
    },
    async close() {
      await db.close()
    },
  }
}
