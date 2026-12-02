/**
 * Postgres (Neon) schema for the catalog, student, badge-issuance and blank mC Token stores.
 *
 * Mirrors the SQLite schema in lib/academic-structure.ts (ACADEMIC_SCHEMA_VERSION 4):
 * same tables, columns, CHECKs, foreign keys (ON DELETE RESTRICT) and partial unique
 * indexes. Every statement is idempotent (CREATE ... IF NOT EXISTS), so running it on a
 * new or already-migrated database is safe and never touches existing rows.
 *
 * Differences from SQLite, kept so record shapes stay identical:
 *   - ids are SERIAL (int4) instead of INTEGER PRIMARY KEY AUTOINCREMENT;
 *   - asaId, sessionAsa and amountMicroAlgos are BIGINT (Algorand ids/amounts are uint64);
 *     the SqlDb layer turns them back into JS numbers;
 *   - timestamps stay TEXT (ISO-8601 strings), exactly as in SQLite;
 *   - `COLLATE NOCASE` unique indexes become unique indexes on lower(column);
 *   - identifiers are unquoted, so Postgres stores them lower-case (SqlDb maps them back);
 *   - PRAGMA user_version is replaced by a one-row schema_version table.
 *
 * Postgres needs no v1→v4 migrations: there has never been an older Postgres schema.
 *
 * Version 5 adds the university sign-up and transcript tables (lib/university-records.ts). They
 * are plain tables with no foreign keys; SQLite keeps ACADEMIC_SCHEMA_VERSION 4 (PRAGMA user_version)
 * because its sign-up and transcript tables are created outside ensureAcademicSchema.
 *
 * Version 6 adds a partial unique index on lower(contactEmail) WHERE status = 'pending', so two
 * concurrent sign-ups for the same email cannot both land as pending. If a v5 database already
 * has duplicate pending rows, ensurePostgresSchema throws (row ids, no emails) and changes nothing.
 */
import type { PgSqlDb } from './sql-db'
import { assertNoPendingEmailDuplicates } from '../university-records'

/** schema_version.version on Postgres: 4 = catalog, students, issuances, blank tokens; 5 adds sign-ups and transcripts; 6 adds the pending-email unique index. */
export const POSTGRES_SCHEMA_VERSION = 6

/** One statement per entry (PGlite and the extended query protocol run one statement at a time). */
export const POSTGRES_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS schema_version (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    updatedAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS campuses (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    location TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS departments (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_departments_campus ON departments(campusId)`,
  `CREATE TABLE IF NOT EXISTS courses (
    id SERIAL PRIMARY KEY,
    departmentId INTEGER NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    credits INTEGER,
    description TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_courses_department ON courses(departmentId)`,
  `CREATE INDEX IF NOT EXISTS idx_campuses_archived ON campuses(archivedAt)`,
  `CREATE INDEX IF NOT EXISTS idx_departments_archived ON departments(archivedAt)`,
  `CREATE INDEX IF NOT EXISTS idx_courses_archived ON courses(archivedAt)`,
  // Active-row (archivedAt IS NULL) case-insensitive uniques, like SQLite's COLLATE NOCASE partial indexes.
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_campuses_code_active ON campuses (lower(code)) WHERE archivedAt IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_campuses_name_active ON campuses (lower(name)) WHERE archivedAt IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_departments_campus_code_active ON departments (campusId, lower(code)) WHERE archivedAt IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_departments_campus_name_active ON departments (campusId, lower(name)) WHERE archivedAt IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_courses_department_code_active ON courses (departmentId, lower(code)) WHERE archivedAt IS NULL`,
  `CREATE TABLE IF NOT EXISTS students (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    studentId TEXT NOT NULL,
    name TEXT,
    studentHash TEXT,
    walletAddress TEXT,
    linkedAt TEXT,
    source TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_students_campus_studentId ON students (campusId, lower(studentId))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_students_campus_hash_active
    ON students (campusId, studentHash) WHERE studentHash IS NOT NULL AND archivedAt IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_students_campus_wallet_active
    ON students (campusId, walletAddress) WHERE walletAddress IS NOT NULL AND archivedAt IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_students_campus ON students(campusId)`,
  `CREATE INDEX IF NOT EXISTS idx_students_wallet ON students(walletAddress)`,
  `CREATE INDEX IF NOT EXISTS idx_students_archived ON students(archivedAt)`,
  `CREATE TABLE IF NOT EXISTS treasury_seeds (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    studentRowId INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
    studentHash TEXT NOT NULL,
    walletAddress TEXT NOT NULL,
    amountMicroAlgos BIGINT NOT NULL,
    note TEXT NOT NULL,
    queuedAt TEXT NOT NULL,
    queuedBy TEXT,
    paymentJson TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_treasury_seeds_campus_hash ON treasury_seeds (campusId, studentHash)`,
  `CREATE INDEX IF NOT EXISTS idx_treasury_seeds_campus ON treasury_seeds(campusId)`,
  `CREATE TABLE IF NOT EXISTS blank_mc_tokens (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    asaId BIGINT NOT NULL,
    issuerAddress TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sealed')),
    issuanceId INTEGER,
    chainVerified INTEGER NOT NULL DEFAULT 0,
    network TEXT NOT NULL,
    recordedAt TEXT NOT NULL,
    recordedBy TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_blank_mc_tokens_asa ON blank_mc_tokens (asaId)`,
  `CREATE INDEX IF NOT EXISTS idx_blank_mc_tokens_pool ON blank_mc_tokens (campusId, issuerAddress, status)`,
  `CREATE TABLE IF NOT EXISTS badge_issuances (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    requestHash TEXT NOT NULL,
    studentRowId INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
    courseId INTEGER NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
    sessionAsa BIGINT NOT NULL,
    walletAddress TEXT NOT NULL,
    issuerAddress TEXT NOT NULL,
    term TEXT NOT NULL,
    hashVerified INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('seal_queued', 'sealed', 'released')),
    noteJson TEXT NOT NULL,
    asaId BIGINT NOT NULL,
    sealJson TEXT NOT NULL,
    network TEXT NOT NULL,
    approvedAt TEXT NOT NULL,
    approvedBy TEXT,
    sealTxId TEXT,
    sealedAt TEXT,
    sealedBy TEXT,
    sealChainVerified INTEGER NOT NULL DEFAULT 0,
    releasedAt TEXT,
    releasedBy TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_issuances_campus_request
    ON badge_issuances (campusId, requestHash) WHERE status != 'released'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_issuances_asa ON badge_issuances (asaId) WHERE status != 'released'`,
  `CREATE INDEX IF NOT EXISTS idx_badge_issuances_campus ON badge_issuances(campusId)`,
  // University sign-ups and transcripts (same columns as SQLite; courses and verificationDocuments are JSON text).
  `CREATE TABLE IF NOT EXISTS transcripts (
    id SERIAL PRIMARY KEY,
    studentAddress TEXT NOT NULL,
    universityAddress TEXT NOT NULL,
    courses TEXT NOT NULL,
    hash TEXT NOT NULL,
    ipfs_cid TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_transcripts_student ON transcripts (studentAddress)`,
  `CREATE TABLE IF NOT EXISTS university_signups (
    id SERIAL PRIMARY KEY,
    walletAddress TEXT,
    institutionName TEXT NOT NULL,
    contactName TEXT,
    contactTitle TEXT,
    contactEmail TEXT NOT NULL,
    contactPhone TEXT,
    institutionWebsite TEXT NOT NULL,
    verificationDocuments TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    submittedAt TEXT NOT NULL,
    reviewedAt TEXT,
    reviewedBy TEXT,
    rejectionReason TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_signups_wallet ON university_signups(walletAddress)`,
  `CREATE INDEX IF NOT EXISTS idx_signups_email ON university_signups(lower(contactEmail))`,
  `CREATE INDEX IF NOT EXISTS idx_signups_status ON university_signups(status)`,
  // Primary guarantee: at most one pending row per email (case-insensitive). Created only after a
  // duplicate check; existing duplicate pending rows cause a loud failure and no schema change.
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_signups_pending_email ON university_signups (lower(contactEmail)) WHERE status = 'pending'`,
]

/** Arbitrary constant key for pg_advisory_xact_lock so concurrent cold starts migrate one at a time. */
const SCHEMA_LOCK_KEY = 691_604

/** Create the schema if missing and record schema_version = POSTGRES_SCHEMA_VERSION (never lowers it). Idempotent. */
export async function ensurePostgresSchema(db: PgSqlDb): Promise<void> {
  await db.transaction(
    async () => {
      await db.rawQuery('SELECT pg_advisory_xact_lock(?)', [SCHEMA_LOCK_KEY])
      for (const sql of POSTGRES_SCHEMA_STATEMENTS) {
        if (sql.includes('ux_signups_pending_email')) await assertNoPendingEmailDuplicates(db)
        await db.rawQuery(sql)
      }
      await db.rawQuery(
        `INSERT INTO schema_version (id, version, updatedAt) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, updatedAt = EXCLUDED.updatedAt
         WHERE schema_version.version < EXCLUDED.version`,
        [POSTGRES_SCHEMA_VERSION, new Date().toISOString()]
      )
    },
    { skipReady: true }
  )
}

/** Read the recorded schema version (0 when the table is missing or empty). */
export async function readPostgresSchemaVersion(db: PgSqlDb): Promise<number> {
  const exists = await db.rawQuery(`SELECT to_regclass('schema_version') IS NOT NULL AS present`)
  if (!exists.rows[0]?.present) return 0
  const r = await db.rawQuery('SELECT version FROM schema_version WHERE id = 1')
  return r.rows[0] ? Number(r.rows[0].version) : 0
}
