/**
 * Postgres (Neon) schema for the catalog, student, badge-request and badge-issuance stores.
 *
 * Mirrors the SQLite schema in lib/academic-structure.ts (ACADEMIC_SCHEMA_VERSION 5):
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
 *
 * Version 7 adds the off-chain badge_requests table (campus-verified student wallet: walletVerifiedAt,
 * verifiedBy) and drops the per-ASA issuance unique index ux_badge_issuances_asa, because every
 * metaBADGE is now one unit of the same mC Token ASA. Safe for existing rows: a new table, a
 * dropped index and a new plain index. A v6 database keeps its old blank_mc_tokens table and rows
 * untouched; nothing reads or writes it any more, and a new database does not create it.
 *
 * Version 8 adds badge_requests.studentFiled (1 when the student filed the request from the student
 * portal; existing rows are campus-filed, 0) and badge_requests.isOpen (1 while the request is open:
 * no issuance, waiting for its seal group, or released, which the campus can approve again; 0 once a
 * metaBADGE is sealed) and a partial unique index on (campusId, walletAddress) WHERE studentFiled = 1
 * AND isOpen = 1, so concurrent student POSTs cannot create two open requests for one wallet. Requests
 * the campus files are not limited by it. Existing rows are backfilled when isOpen is added. If open
 * student-filed duplicates already exist, the migration throws (row ids only) and changes nothing.
 *
 * Version 9 adds campuses.treasuryAddress (NULL for existing campuses, which keep resolving from the
 * env fallbacks) and the campus_treasury_history audit table (old and new address, actor, time,
 * network; ON DELETE RESTRICT). A new column and a new table: existing rows are not changed. Any
 * error rolls the whole migration back and the version stays as it was.
 *
 * Version 10 adds treasury_auth_sessions (sid primary key, nonce, campusId, treasury, origin,
 * adminTokenHash, status pending | verified | collected, expiresAt, createdAt): the pending campus
 * Treasury sign-ins, kept in the database so any serverless instance can complete one. A new table
 * only; the same transaction rolls back on any error.
 *
 * Version 11 adds treasury_auth_sessions.purpose ('step-up' for a Google admin, the default for
 * existing rows; 'login' for a Treasury-only login) and treasury_auth_sessions.failure (why a login
 * was refused). Two new columns in the same transaction; existing rows are not changed otherwise.
 */
import type { PgSqlDb } from './sql-db'
import { assertNoPendingEmailDuplicates } from '../university-records'

/** schema_version.version on Postgres: 4 = catalog, students, issuances; 5 adds sign-ups and transcripts; 6 adds the pending-email unique index; 7 adds badge_requests and drops the per-ASA issuance unique; 8 adds open student-filed requests; 9 adds the campus Treasury address and its audit table; 10 adds treasury_auth_sessions (pending campus Treasury sign-ins); 11 adds treasury_auth_sessions.purpose ('step-up' or 'login') and .failure. */
export const POSTGRES_SCHEMA_VERSION = 11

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
  // v7: every metaBADGE is a unit of the same mC Token ASA, so the per-ASA unique index goes.
  `DROP INDEX IF EXISTS ux_badge_issuances_asa`,
  `CREATE INDEX IF NOT EXISTS idx_badge_issuances_campus ON badge_issuances(campusId)`,
  `CREATE INDEX IF NOT EXISTS idx_badge_issuances_wallet_asa ON badge_issuances (walletAddress, asaId)`,
  `CREATE TABLE IF NOT EXISTS badge_requests (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    requestHash TEXT NOT NULL,
    studentRowId INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
    walletAddress TEXT NOT NULL,
    hashVerified INTEGER NOT NULL DEFAULT 0,
    issuanceId INTEGER,
    requestedAt TEXT NOT NULL,
    requestedBy TEXT,
    walletVerifiedAt TEXT,
    verifiedBy TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_requests_campus_hash ON badge_requests (campusId, requestHash)`,
  `CREATE INDEX IF NOT EXISTS idx_badge_requests_campus ON badge_requests(campusId)`,
  // v8: one open student-filed request per wallet on a campus (checked for duplicates first).
  `ALTER TABLE badge_requests ADD COLUMN IF NOT EXISTS "studentFiled" INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE badge_requests ADD COLUMN IF NOT EXISTS "isOpen" INTEGER NOT NULL DEFAULT 1`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_requests_student_open_wallet ON badge_requests (campusId, walletAddress) WHERE "studentFiled" = 1 AND "isOpen" = 1`,
  // v9: campus Treasury address (set by a super admin in Campuses) and its audit history.
  `ALTER TABLE campuses ADD COLUMN IF NOT EXISTS treasuryAddress TEXT`,
  `CREATE TABLE IF NOT EXISTS campus_treasury_history (
    id SERIAL PRIMARY KEY,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    oldAddress TEXT,
    newAddress TEXT NOT NULL,
    changedBy TEXT,
    changedAt TEXT NOT NULL,
    network TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_campus_treasury_history_campus ON campus_treasury_history(campusId)`,
  // v10: pending campus Treasury sign-ins (treasury-auth-protocol-v1), shared by every instance.
  `CREATE TABLE IF NOT EXISTS treasury_auth_sessions (
    sid TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    campusId INTEGER NOT NULL,
    treasury TEXT NOT NULL,
    origin TEXT NOT NULL,
    adminTokenHash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'verified', 'collected')),
    expiresAt TEXT NOT NULL,
    createdAt TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_treasury_auth_sessions_expires ON treasury_auth_sessions(expiresAt)`,
  // v11: Treasury-only login sessions share the table; existing rows are step-ups for a Google admin.
  `ALTER TABLE treasury_auth_sessions ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'step-up' CHECK (purpose IN ('step-up', 'login'))`,
  `ALTER TABLE treasury_auth_sessions ADD COLUMN IF NOT EXISTS failure TEXT`,
  // v11 also (L2): server-side Treasury login sessions, per-campus leftGen and snapshots (see SQLite v9).
  `CREATE TABLE IF NOT EXISTS treasury_login_sessions (
    "loginId" TEXT PRIMARY KEY,
    treasury TEXT NOT NULL,
    "createdAt" TEXT NOT NULL,
    "expiresAt" TEXT NOT NULL,
    "endedAt" TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_treasury_login_sessions_treasury ON treasury_login_sessions(treasury)`,
  `CREATE TABLE IF NOT EXISTS treasury_login_campus_left (
    "campusId" INTEGER PRIMARY KEY,
    "leftGen" INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS treasury_login_campus_snapshot (
    "loginId" TEXT NOT NULL,
    "campusId" INTEGER NOT NULL,
    "leftGen" INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY ("loginId", "campusId")
  )`,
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

async function badgeRequestsHasIsOpen(db: PgSqlDb): Promise<boolean> {
  const r = await db.rawQuery(
    `SELECT 1 AS one FROM information_schema.columns WHERE table_name = 'badge_requests' AND column_name = 'isOpen'`
  )
  return r.rows.length > 0
}

/** v8: add isOpen if missing and backfill it once from the sealed issuances. */
async function prepareBadgeRequestsOpen(db: PgSqlDb): Promise<void> {
  if (await badgeRequestsHasIsOpen(db)) return
  await db.rawQuery(`ALTER TABLE badge_requests ADD COLUMN "isOpen" INTEGER NOT NULL DEFAULT 1`)
  await db.rawQuery(`
    UPDATE badge_requests SET "isOpen" = 0
    WHERE EXISTS (
      SELECT 1 FROM badge_issuances i
      WHERE i.campusId = badge_requests.campusId AND i.requestHash = badge_requests.requestHash AND i.status = 'sealed'
    )`)
}

/** Before the open-request unique index: throw if open duplicates exist. Row ids only. */
async function assertNoOpenBadgeRequestDuplicates(db: PgSqlDb): Promise<void> {
  const rows = (
    await db.rawQuery(`
      SELECT id, campusId, walletAddress FROM badge_requests WHERE "studentFiled" = 1 AND "isOpen" = 1 ORDER BY id`)
  ).rows as Array<{ id: number; campusid: number; walletaddress: string }>
  const groups = new Map<string, number[]>()
  for (const r of rows) {
    const k = `${r.campusid}|${r.walletaddress}`
    groups.set(k, [...(groups.get(k) ?? []), Number(r.id)])
  }
  const sets = [...groups.values()].filter((ids) => ids.length > 1)
  if (sets.length) {
    throw new Error(
      `Cannot add a unique index on open student badge requests: ${sets.length} duplicate set${sets.length === 1 ? '' : 's'} (ids ${sets
        .map((ids) => ids.join(', '))
        .join('; ')}). Resolve the duplicates first. No rows were changed.`
    )
  }
}

/** Create the schema if missing and record schema_version = POSTGRES_SCHEMA_VERSION (never lowers it). Idempotent. */
export async function ensurePostgresSchema(db: PgSqlDb): Promise<void> {
  await db.transaction(
    async () => {
      await db.rawQuery('SELECT pg_advisory_xact_lock(?)', [SCHEMA_LOCK_KEY])
      for (const sql of POSTGRES_SCHEMA_STATEMENTS) {
        if (sql.includes('ux_signups_pending_email')) await assertNoPendingEmailDuplicates(db)
        if (sql.startsWith('ALTER TABLE badge_requests ADD COLUMN IF NOT EXISTS "isOpen"')) await prepareBadgeRequestsOpen(db)
        if (sql.includes('ux_badge_requests_student_open_wallet')) await assertNoOpenBadgeRequestDuplicates(db)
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
