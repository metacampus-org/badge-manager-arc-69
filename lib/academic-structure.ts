import type Database from 'better-sqlite3'
import algosdk from 'algosdk'
import { isForeignKeyViolation, isUniqueViolation, toSqlDb, type SqlDb } from './storage/sql-db'

/**
 * Campuses → departments → courses for the University Admin area.
 *
 * Schema version is tracked with SQLite's PRAGMA user_version (Postgres: the
 * schema_version table, see lib/storage/postgres-schema.ts):
 *   0 = original schema (transcripts, university_signups only)
 *   1 = adds campuses, departments, courses
 *   2 = adds archivedAt on campuses, departments and courses
 *   3 = unique name/code indexes ignore archived rows; students + treasury_seeds
 *   4 = badge_issuances (seal_queued|sealed|released; partial unique on
 *       (campusId, requestHash) where status != released; on-chain seal check)
 *   5 = off-chain badge_requests (campus-verified student wallet); drops the per-ASA
 *       issuance unique index, since every metaBADGE is a unit of the same mC Token ASA.
 *       A v4 database keeps its old blank_mc_tokens table and rows untouched; nothing
 *       reads or writes it any more.
 *   6 = badge_requests.studentFiled and isOpen, with one open student-filed request per wallet
 *   7 = campuses.treasuryAddress (the campus Treasury address a super admin sets in Campuses)
 *       and the campus_treasury_history audit table (old and new address, actor, time). Existing
 *       campuses keep a NULL address, so they still resolve from the env fallbacks.
 * Every statement is CREATE ... IF NOT EXISTS, DROP INDEX IF EXISTS or ADD COLUMN if
 * missing, so running this on any database (new, old or already migrated) is safe and
 * never touches existing rows.
 *
 * No delete: the store and API offer list, add, edit, archive and unarchive.
 * DELETE on the HTTP API returns 405. Courses are never deleted. Campuses and
 * departments are archived too, because departments and courses reference them.
 * Students are archived, never deleted. Foreign keys still use ON DELETE
 * RESTRICT, with PRAGMA foreign_keys = ON.
 *
 * Archiving a campus also archives its unarchived departments and their
 * unarchived courses (one transaction). Archiving a department archives its
 * unarchived courses. Unarchive does not cascade: restore the parent first,
 * then the children. Unique name/code indexes apply only to active rows
 * (WHERE archivedAt IS NULL), so an archived name or code can be reused.
 * PATCH on an archived campus, department or course returns 409 until it is
 * unarchived.
 */

/**
 * PRAGMA user_version. 4: catalog, students, treasury seeds and badge issuances. 5: off-chain
 * badge_requests table, and the per-ASA issuance unique index is dropped (every metaBADGE is a
 * unit of the same mC Token ASA). Existing rows are kept as they are. 6: badge_requests.studentFiled and
 * a partial unique index that allows one open student-filed request per wallet on a campus.
 * 7: campuses.treasuryAddress and the campus_treasury_history audit table.
 * 8: treasury_auth_sessions (pending campus Treasury sign-ins kept in the database, not in memory).
 * 9: treasury_auth_sessions.purpose ('step-up' for a Google admin, 'login' for a Treasury-only login)
 *    and treasury_auth_sessions.failure (why a login sign-in was refused, shown to the browser).
 */
export const ACADEMIC_SCHEMA_VERSION = 9

const ACADEMIC_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS campuses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    location TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  );
  CREATE TABLE IF NOT EXISTS departments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_departments_campus ON departments(campusId);
  CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    departmentId INTEGER NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    credits INTEGER,
    description TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    archivedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_courses_department ON courses(departmentId);
`

function tableHasColumn(db: Database.Database, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.some((c) => c.name === column)
}


/**
 * v4 was never pushed, but local/QA copies may already have the earlier v4 shape
 * (no `released` status, unique on every requestHash). Rebuild that table in place
 * when needed, add missing columns, and replace the unique indexes with partial
 * ones so a released request can be approved again. Never deletes rows.
 */
function migrateBadgeIssuancesShape(db: Database.Database): void {
  const table = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'badge_issuances'`)
    .get() as { sql: string } | undefined
  if (!table) return

  const addIfMissing: Array<[string, string]> = [
    ['sealChainVerified', 'INTEGER NOT NULL DEFAULT 0'],
    ['releasedAt', 'TEXT'],
    ['releasedBy', 'TEXT'],
  ]
  for (const [name, decl] of addIfMissing) {
    if (!tableHasColumn(db, 'badge_issuances', name)) {
      db.exec(`ALTER TABLE badge_issuances ADD COLUMN ${name} ${decl}`)
    }
  }

  const sqlNow = (
    db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'badge_issuances'`).get() as { sql: string }
  ).sql
  if (!sqlNow.includes("'released'")) {
    db.pragma('foreign_keys = OFF')
    db.exec(`ALTER TABLE badge_issuances RENAME TO badge_issuances_old`)
    db.exec(`
      CREATE TABLE badge_issuances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
        requestHash TEXT NOT NULL,
        studentRowId INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
        courseId INTEGER NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
        sessionAsa INTEGER NOT NULL,
        walletAddress TEXT NOT NULL,
        issuerAddress TEXT NOT NULL,
        term TEXT NOT NULL,
        hashVerified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('seal_queued', 'sealed', 'released')),
        noteJson TEXT NOT NULL,
        asaId INTEGER NOT NULL,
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
      )
    `)
    db.exec(`INSERT INTO badge_issuances SELECT * FROM badge_issuances_old`)
    db.exec(`DROP TABLE badge_issuances_old`)
    db.pragma('foreign_keys = ON')
  }

  db.exec(`DROP INDEX IF EXISTS ux_badge_issuances_campus_request`)
  // v5: every metaBADGE is a unit of the same mC Token ASA, so the per-ASA unique index goes.
  db.exec(`DROP INDEX IF EXISTS ux_badge_issuances_asa`)
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_issuances_campus_request
      ON badge_issuances(campusId, requestHash) WHERE status != 'released';
    CREATE INDEX IF NOT EXISTS idx_badge_issuances_campus ON badge_issuances(campusId);
    CREATE INDEX IF NOT EXISTS idx_badge_issuances_wallet_asa ON badge_issuances(walletAddress, asaId);
  `)
}


/**
 * v6: badge_requests.studentFiled marks a request the student filed from the student portal
 * (existing rows are campus-filed: 0), and badge_requests.isOpen marks a request that is still
 * open: no issuance yet, waiting for its seal group, or released (the campus can approve a
 * released request again). Only a sealed metaBADGE closes it (recordSealed clears isOpen, release
 * sets it again). Existing rows are backfilled once from badge_issuances when isOpen is added.
 * The partial unique index ux_badge_requests_student_open_wallet on (campusId, walletAddress)
 * WHERE studentFiled = 1 AND isOpen = 1 allows one open student-filed request per (campus, wallet):
 * two concurrent student POSTs cannot both create one. Requests the
 * campus files are not limited by it (a campus may hold several requests for one wallet).
 * If open student-filed duplicates already exist, the migration throws, names only the row ids,
 * and changes nothing else.
 */

function migrateBadgeRequestsOpen(db: Database.Database): void {
  const hasTable = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'badge_requests'`)
    .get() as { name?: string } | undefined
  if (!hasTable) return
  const run = db.transaction(() => {
    if (!tableHasColumn(db, 'badge_requests', 'studentFiled')) {
      db.exec(`ALTER TABLE badge_requests ADD COLUMN studentFiled INTEGER NOT NULL DEFAULT 0`)
    }
    if (!tableHasColumn(db, 'badge_requests', 'isOpen')) {
      db.exec(`ALTER TABLE badge_requests ADD COLUMN isOpen INTEGER NOT NULL DEFAULT 1`)
      db.exec(`
        UPDATE badge_requests SET isOpen = 0
        WHERE EXISTS (
          SELECT 1 FROM badge_issuances i
          WHERE i.campusId = badge_requests.campusId AND i.requestHash = badge_requests.requestHash AND i.status = 'sealed'
        )`)
    }
    const dups = db
      .prepare(`
        SELECT GROUP_CONCAT(id) AS ids FROM badge_requests
        WHERE studentFiled = 1 AND isOpen = 1
        GROUP BY campusId, walletAddress HAVING COUNT(*) > 1 ORDER BY MIN(id)`)
      .all() as Array<{ ids: string }>
    if (dups.length) {
      const sets = dups.map((d) => d.ids.split(',').map(Number).sort((a, b) => a - b))
      throw new Error(
        `Cannot add a unique index on open student badge requests: ${sets.length} duplicate set${sets.length === 1 ? '' : 's'} (ids ${sets
          .map((ids) => ids.join(', '))
          .join('; ')}). Resolve the duplicates first. No rows were changed.`
      )
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_requests_student_open_wallet
        ON badge_requests(campusId, walletAddress)
        WHERE studentFiled = 1 AND isOpen = 1`)
  })
  run()
}

/**
 * v7: campuses.treasuryAddress (NULL for existing rows) and the campus_treasury_history audit
 * table. Runs inside the schema transaction; any error (or a column that is still missing
 * afterwards) throws, so the version is not bumped and nothing is half-applied.
 */
function migrateCampusTreasury(db: Database.Database): void {
  if (!tableHasColumn(db, 'campuses', 'treasuryAddress')) {
    db.exec(`ALTER TABLE campuses ADD COLUMN treasuryAddress TEXT`)
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS campus_treasury_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
      oldAddress TEXT,
      newAddress TEXT NOT NULL,
      changedBy TEXT,
      changedAt TEXT NOT NULL,
      network TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_campus_treasury_history_campus ON campus_treasury_history(campusId);
  `)
  if (!tableHasColumn(db, 'campuses', 'treasuryAddress')) {
    throw new Error('Campus Treasury migration failed: campuses.treasuryAddress is missing after ALTER TABLE. No rows were changed.')
  }
}

/**
 * v8: treasury_auth_sessions, the pending campus Treasury sign-ins (treasury-auth-protocol-v1). A new
 * table only; no existing row changes. Runs inside the schema transaction; if the table is missing
 * afterwards it throws, so the version is not bumped.
 */
function migrateTreasuryAuthSessions(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS treasury_auth_sessions (
      sid TEXT PRIMARY KEY,
      nonce TEXT NOT NULL,
      campusId INTEGER NOT NULL,
      treasury TEXT NOT NULL,
      origin TEXT NOT NULL,
      adminTokenHash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'verified', 'collected')),
      expiresAt TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_treasury_auth_sessions_expires ON treasury_auth_sessions(expiresAt);
  `)
  const present = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'treasury_auth_sessions'").get()
  if (!present || !tableHasColumn(db, 'treasury_auth_sessions', 'adminTokenHash')) {
    throw new Error('Treasury sign-in migration failed: treasury_auth_sessions is missing after CREATE TABLE. No rows were changed.')
  }
}

/**
 * v9: a Treasury sign-in is either a step-up for a Google admin ('step-up', the existing rows) or a
 * Treasury-only login ('login'); failure records why a login was refused. Added in place; existing
 * rows keep purpose 'step-up'. Throws (and the surrounding transaction rolls back) if a column is
 * still missing afterwards.
 */
const TREASURY_LOGIN_SERVER_TABLES = [
  'CREATE TABLE IF NOT EXISTS treasury_login_sessions (loginId TEXT PRIMARY KEY, treasury TEXT NOT NULL, createdAt TEXT NOT NULL, expiresAt TEXT NOT NULL, endedAt TEXT)',
  'CREATE INDEX IF NOT EXISTS idx_treasury_login_sessions_treasury ON treasury_login_sessions(treasury)',
  'CREATE TABLE IF NOT EXISTS treasury_login_campus_left (campusId INTEGER PRIMARY KEY, leftGen INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS treasury_login_campus_snapshot (loginId TEXT NOT NULL, campusId INTEGER NOT NULL, leftGen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (loginId, campusId))',
]

function migrateTreasuryLoginColumns(db: Database.Database): void {
  if (!tableHasColumn(db, 'treasury_auth_sessions', 'purpose')) {
    db.exec("ALTER TABLE treasury_auth_sessions ADD COLUMN purpose TEXT NOT NULL DEFAULT 'step-up' CHECK (purpose IN ('step-up', 'login'))")
  }
  if (!tableHasColumn(db, 'treasury_auth_sessions', 'failure')) {
    db.exec('ALTER TABLE treasury_auth_sessions ADD COLUMN failure TEXT')
  }
  if (!tableHasColumn(db, 'treasury_auth_sessions', 'purpose') || !tableHasColumn(db, 'treasury_auth_sessions', 'failure')) {
    throw new Error('Treasury login migration failed: treasury_auth_sessions.purpose or .failure is missing. No rows were changed.')
    // v9 also (L2): server-side Treasury login sessions, the per-campus leftGen counter and each
  // login's snapshot of those counters.
  for (const sql of TREASURY_LOGIN_SERVER_TABLES) db.exec(sql)
  if (!tableHasColumn(db, 'treasury_login_sessions', 'loginId') || !tableHasColumn(db, 'treasury_login_campus_left', 'leftGen')) {
    throw new Error('Treasury login migration failed: treasury_login_sessions or treasury_login_campus_left is missing. No rows were changed.')
  }
}
  // v9 also (L2): server-side Treasury login sessions, the per-campus leftGen counter and each
  // login's snapshot of those counters.
  for (const sql of TREASURY_LOGIN_SERVER_TABLES) db.exec(sql)
  if (!tableHasColumn(db, 'treasury_login_sessions', 'loginId') || !tableHasColumn(db, 'treasury_login_campus_left', 'leftGen')) {
    throw new Error('Treasury login migration failed: treasury_login_sessions or treasury_login_campus_left is missing. No rows were changed.')
  }
}

/** Idempotent migration: creates the academic, student and badge-issuance tables, adds archivedAt, and sets user_version to ACADEMIC_SCHEMA_VERSION. */
export function ensureAcademicSchema(db: Database.Database): void {
  db.pragma('foreign_keys = ON')
  const current = Number(db.pragma('user_version', { simple: true }) || 0)
  const migrate = db.transaction(() => {
    db.exec(ACADEMIC_SCHEMA_SQL)
    // Version-1 databases already have the tables without archivedAt; ADD COLUMN if missing.
    for (const table of ['campuses', 'departments', 'courses'] as const) {
      if (!tableHasColumn(db, table, 'archivedAt')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN archivedAt TEXT`)
      }
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_campuses_archived ON campuses(archivedAt);
      CREATE INDEX IF NOT EXISTS idx_departments_archived ON departments(archivedAt);
      CREATE INDEX IF NOT EXISTS idx_courses_archived ON courses(archivedAt);
    `)
    // v3: drop the all-row unique indexes (from v1/v2) and keep only active-row ones.
    db.exec(`
      DROP INDEX IF EXISTS ux_campuses_code;
      DROP INDEX IF EXISTS ux_campuses_name;
      DROP INDEX IF EXISTS ux_departments_campus_code;
      DROP INDEX IF EXISTS ux_departments_campus_name;
      DROP INDEX IF EXISTS ux_courses_department_code;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_campuses_code_active ON campuses(code COLLATE NOCASE) WHERE archivedAt IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_campuses_name_active ON campuses(name COLLATE NOCASE) WHERE archivedAt IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_departments_campus_code_active ON departments(campusId, code COLLATE NOCASE) WHERE archivedAt IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_departments_campus_name_active ON departments(campusId, name COLLATE NOCASE) WHERE archivedAt IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_courses_department_code_active ON courses(departmentId, code COLLATE NOCASE) WHERE archivedAt IS NULL;
    `)
    db.exec(`
      CREATE TABLE IF NOT EXISTS students (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_students_campus_studentId
        ON students(campusId, studentId COLLATE NOCASE);
      CREATE UNIQUE INDEX IF NOT EXISTS ux_students_campus_hash_active
        ON students(campusId, studentHash) WHERE studentHash IS NOT NULL AND archivedAt IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS ux_students_campus_wallet_active
        ON students(campusId, walletAddress) WHERE walletAddress IS NOT NULL AND archivedAt IS NULL;
      CREATE INDEX IF NOT EXISTS idx_students_campus ON students(campusId);
      CREATE INDEX IF NOT EXISTS idx_students_wallet ON students(walletAddress);
      CREATE INDEX IF NOT EXISTS idx_students_archived ON students(archivedAt);

      CREATE TABLE IF NOT EXISTS treasury_seeds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
        studentRowId INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
        studentHash TEXT NOT NULL,
        walletAddress TEXT NOT NULL,
        amountMicroAlgos INTEGER NOT NULL,
        note TEXT NOT NULL,
        queuedAt TEXT NOT NULL,
        queuedBy TEXT,
        paymentJson TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_treasury_seeds_campus_hash
        ON treasury_seeds(campusId, studentHash);
      CREATE INDEX IF NOT EXISTS idx_treasury_seeds_campus ON treasury_seeds(campusId);

      CREATE TABLE IF NOT EXISTS badge_issuances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
        requestHash TEXT NOT NULL,
        studentRowId INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
        courseId INTEGER NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
        sessionAsa INTEGER NOT NULL,
        walletAddress TEXT NOT NULL,
        issuerAddress TEXT NOT NULL,
        term TEXT NOT NULL,
        hashVerified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('seal_queued', 'sealed', 'released')),
        noteJson TEXT NOT NULL,
        asaId INTEGER NOT NULL,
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
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_issuances_campus_request
        ON badge_issuances(campusId, requestHash) WHERE status != 'released';
      CREATE INDEX IF NOT EXISTS idx_badge_issuances_campus ON badge_issuances(campusId);

      CREATE TABLE IF NOT EXISTS badge_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_badge_requests_campus_hash ON badge_requests(campusId, requestHash);
      CREATE INDEX IF NOT EXISTS idx_badge_requests_campus ON badge_requests(campusId);
    `)
    migrateBadgeIssuancesShape(db)
    migrateBadgeRequestsOpen(db)
    migrateCampusTreasury(db)
    migrateTreasuryAuthSessions(db)
    migrateTreasuryLoginColumns(db)
    if (current < ACADEMIC_SCHEMA_VERSION) {
      db.pragma(`user_version = ${ACADEMIC_SCHEMA_VERSION}`)
    }
  })
  migrate()
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CatalogListOptions {
  /** When true, lists include archived rows. Default: hide archived. */
  includeArchived?: boolean
}

export interface Campus {
  id: number
  name: string
  code: string
  location: string | null
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  /** Campus Treasury address set by a super admin in Campuses; null = use the env fallbacks. */
  treasuryAddress?: string | null
  departmentCount?: number
}

/** One audit row per Treasury address set or change (never removed). */
export interface CampusTreasuryChange {
  id: number
  campusId: number
  oldAddress: string | null
  newAddress: string
  changedBy: string | null
  changedAt: string
  network: string
}

export interface CampusTreasuryUpdate {
  campus: Campus
  /** The audit row written, or null when the address was already set to that value. */
  change: CampusTreasuryChange | null
}

export interface Department {
  id: number
  campusId: number
  campusName?: string
  name: string
  code: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  courseCount?: number
}

export interface AcademicCourse {
  id: number
  departmentId: number
  departmentName?: string
  campusId?: number
  name: string
  code: string
  credits: number | null
  description: string | null
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

/** Error carrying the HTTP status the API should return. */
/** The all-zero Algorand address (AAAA…Y5HFKQ): never a usable campus Treasury. */
export const ZERO_ALGORAND_ADDRESS = algosdk.encodeAddress(new Uint8Array(32))

export class AcademicError extends Error {
  constructor(public status: number, message: string, public details?: Record<string, unknown>) {
    super(message)
    this.name = 'AcademicError'
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Body = Record<string, unknown>

function asObject(body: unknown): Body {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AcademicError(400, 'Request body must be a JSON object')
  }
  return body as Body
}

function reqString(body: Body, field: string, max: number, partial: boolean): string | undefined {
  const raw = body[field]
  if (raw === undefined) {
    if (partial) return undefined
    throw new AcademicError(400, `${field} is required`)
  }
  if (typeof raw !== 'string') throw new AcademicError(400, `${field} must be a string`)
  const v = raw.trim()
  if (!v) throw new AcademicError(400, `${field} is required`)
  if (v.length > max) throw new AcademicError(400, `${field} must be at most ${max} characters`)
  return v
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/

function reqCode(body: Body, partial: boolean): string | undefined {
  const v = reqString(body, 'code', 20, partial)
  if (v !== undefined && !CODE_RE.test(v)) {
    throw new AcademicError(400, 'code may only contain letters, numbers, spaces, dots, dashes and underscores')
  }
  return v
}

function optString(body: Body, field: string, max: number): string | null | undefined {
  const raw = body[field]
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') throw new AcademicError(400, `${field} must be a string`)
  const v = raw.trim()
  if (v.length > max) throw new AcademicError(400, `${field} must be at most ${max} characters`)
  return v || null
}

function optCredits(body: Body): number | null | undefined {
  const raw = body.credits
  if (raw === undefined) return undefined
  if (raw === null || raw === '') return null
  const n = typeof raw === 'string' ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 60) {
    throw new AcademicError(400, 'credits must be a whole number between 0 and 60')
  }
  return n
}

/** Parse a positive integer id (route param, query string or body field). */
export function parseId(raw: unknown, field = 'id'): number {
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) {
    throw new AcademicError(400, `${field} must be a positive integer`)
  }
  return n
}

function rejectUnknown(body: Body, allowed: string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k))
  if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
}

function now(): string {
  return new Date().toISOString()
}

function translateConstraint(err: unknown, what: string): never {
  // SQLITE_CONSTRAINT_UNIQUE / Postgres 23505 and SQLITE_CONSTRAINT_FOREIGNKEY / 23503 map to the same 409s.
  if (isUniqueViolation(err)) {
    throw new AcademicError(409, `${what} with that name or code already exists`)
  }
  if (isForeignKeyViolation(err)) {
    throw new AcademicError(409, `${what} is still referenced by other records`)
  }
  throw err
}

function notArchivedClause(alias: string, includeArchived?: boolean): string {
  return includeArchived ? '' : ` AND ${alias}.archivedAt IS NULL`
}

/**
 * Case-insensitive sort/compare key. SQLite keeps `COLLATE NOCASE` exactly as before;
 * Postgres uses lower(), matching its lower(...) unique indexes.
 */
export function nocase(db: SqlDb, expr: string): string {
  return db.dialect === 'postgres' ? `lower(${expr})` : `${expr} COLLATE NOCASE`
}

// ---------------------------------------------------------------------------
// Repository (CatalogStore on SQLite or Postgres via SqlDb)
// ---------------------------------------------------------------------------

/** L2: a campus's Treasury login membership may have changed; older logins no longer include it. */
async function bumpCampusLoginLeft(db: SqlDb, campusId: number): Promise<void> {
  await db.run(
    'INSERT INTO treasury_login_campus_left ("campusId", "leftGen") VALUES (?, 1) ON CONFLICT ("campusId") DO UPDATE SET "leftGen" = treasury_login_campus_left."leftGen" + 1',
    [campusId]
  )
}

export class AcademicStructureRepo {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  private ci(expr: string): string {
    return nocase(this.db, expr)
  }

  // Campuses ---------------------------------------------------------------

  private campusSelect = `SELECT c.*,
      (SELECT CAST(COUNT(*) AS INTEGER) FROM departments d WHERE d.campusId = c.id AND d.archivedAt IS NULL) AS departmentCount
    FROM campuses c`

  async listCampuses(opts?: CatalogListOptions): Promise<Campus[]> {
    const where = opts?.includeArchived ? '' : ' WHERE c.archivedAt IS NULL'
    return this.db.all<Campus>(`${this.campusSelect}${where} ORDER BY ${this.ci('c.name')}`)
  }

  async getCampus(id: number): Promise<Campus> {
    const row = await this.db.get<Campus>(`${this.campusSelect} WHERE c.id = ?`, [id])
    if (!row) throw new AcademicError(404, `Campus ${id} not found`)
    return row
  }

  async createCampus(input: unknown): Promise<Campus> {
    const body = asObject(input)
    rejectUnknown(body, ['name', 'code', 'location'])
    const name = reqString(body, 'name', 120, false)!
    const code = reqCode(body, false)!
    const location = optString(body, 'location', 120) ?? null
    const ts = now()
    let id: number
    try {
      id = await this.db.insert('INSERT INTO campuses (name, code, location, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)', [
        name,
        code,
        location,
        ts,
        ts,
      ])
    } catch (e) {
      translateConstraint(e, 'A campus')
    }
    return this.getCampus(id)
  }

  async updateCampus(id: number, input: unknown): Promise<Campus> {
    const body = asObject(input)
    rejectUnknown(body, ['name', 'code', 'location'])
    const existing = await this.getCampus(id)
    if (existing.archivedAt) {
      throw new AcademicError(409, 'Cannot edit an archived campus; unarchive it first')
    }
    const name = reqString(body, 'name', 120, true) ?? existing.name
    const code = reqCode(body, true) ?? existing.code
    const loc = optString(body, 'location', 120)
    const location = loc === undefined ? existing.location : loc
    try {
      await this.db.run('UPDATE campuses SET name = ?, code = ?, location = ?, updatedAt = ? WHERE id = ?', [
        name,
        code,
        location,
        now(),
        id,
      ])
    } catch (e) {
      translateConstraint(e, 'A campus')
    }
    return this.getCampus(id)
  }

  async archiveCampus(id: number): Promise<Campus> {
    const existing = await this.getCampus(id)
    if (existing.archivedAt) return existing
    const ts = now()
    await this.db.transaction(async () => {
      await bumpCampusLoginLeft(this.db, id)
      await this.db.run(
        `UPDATE courses SET archivedAt = ?, updatedAt = ?
         WHERE archivedAt IS NULL AND departmentId IN (SELECT id FROM departments WHERE campusId = ?)`,
        [ts, ts, id]
      )
      await this.db.run(
        `UPDATE departments SET archivedAt = ?, updatedAt = ?
         WHERE archivedAt IS NULL AND campusId = ?`,
        [ts, ts, id]
      )
      await this.db.run('UPDATE campuses SET archivedAt = ?, updatedAt = ? WHERE id = ?', [ts, ts, id])
    })
    return this.getCampus(id)
  }

  async unarchiveCampus(id: number): Promise<Campus> {
    const existing = await this.getCampus(id)
    if (!existing.archivedAt) return existing
    try {
      await this.db.transaction(async () => {
        await this.db.run('UPDATE campuses SET archivedAt = NULL, updatedAt = ? WHERE id = ?', [now(), id])
        await bumpCampusLoginLeft(this.db, id)
      })
    } catch (e) {
      translateConstraint(e, 'A campus')
    }
    return this.getCampus(id)
  }

  // Campus Treasury address (super admin only; enforced by the route and withCampusScope) ----

  /**
   * Set or change a campus Treasury address and write one campus_treasury_history row, in one
   * transaction. Body: { treasuryAddress }. Invalid address → 400; archived campus → 409; the same
   * address again → no change and no audit row. There is no way to remove the row or the history.
   * Stores an address only: the app never signs, holds keys or submits.
   */
  async setCampusTreasury(id: number, input: unknown, actor: string | null, network: string): Promise<CampusTreasuryUpdate> {
    const body = asObject(input)
    rejectUnknown(body, ['treasuryAddress'])
    const raw = body.treasuryAddress
    if (raw === undefined || raw === null || raw === '') throw new AcademicError(400, 'treasuryAddress is required')
    if (typeof raw !== 'string') throw new AcademicError(400, 'treasuryAddress must be a string')
    if (!raw.trim()) throw new AcademicError(400, 'treasuryAddress is required')
    const address = raw.trim()
    if (!algosdk.isValidAddress(address)) {
      throw new AcademicError(400, 'treasuryAddress must be a valid Algorand address')
    }
    // Canonical form only: the address must round-trip through decode/encode. algosdk.isValidAddress
    // accepts a final base32 character with non-zero padding bits; Badge Manager iOS rejects those,
    // so the web refuses them here rather than store an address the phone cannot match.
    if (algosdk.encodeAddress(algosdk.decodeAddress(address).publicKey) !== address) {
      throw new AcademicError(400, 'treasuryAddress must be a canonical Algorand address')
    }
    if (address === ZERO_ALGORAND_ADDRESS) {
      throw new AcademicError(400, 'treasuryAddress cannot be the all-zero address')
    }
    // Read the current address inside the same transaction as the update, so concurrent saves
    // each log the address they actually replaced. SQLite: BEGIN IMMEDIATE holds the write lock.
    // Postgres: SELECT ... FOR UPDATE locks the campus row until COMMIT.
    const lock = this.db.dialect === 'postgres' ? ' FOR UPDATE' : ''
    const changeId = await this.db.transaction(async () => {
      const row = await this.db.get<{ archivedAt: string | null; treasuryAddress: string | null }>(
        'SELECT archivedAt, treasuryAddress FROM campuses WHERE id = ?' + lock,
        [id]
      )
      if (!row) throw new AcademicError(404, `Campus ${id} not found`)
      if (row.archivedAt) throw new AcademicError(409, 'Cannot edit an archived campus; unarchive it first')
      const oldAddress = row.treasuryAddress ?? null
      if (oldAddress === address) return null
      const ts = now()
      await this.db.run('UPDATE campuses SET treasuryAddress = ?, updatedAt = ? WHERE id = ?', [address, ts, id])
      await bumpCampusLoginLeft(this.db, id)
      return this.db.insert(
        'INSERT INTO campus_treasury_history (campusId, oldAddress, newAddress, changedBy, changedAt, network) VALUES (?, ?, ?, ?, ?, ?)',
        [id, oldAddress, address, actor, ts, network]
      )
    })
    const change =
      changeId === null ? undefined : await this.db.get<CampusTreasuryChange>('SELECT * FROM campus_treasury_history WHERE id = ?', [changeId])
    return { campus: await this.getCampus(id), change: change ?? null }
  }

  /** Treasury address audit history for a campus, newest first. */
  async listCampusTreasuryHistory(id: number): Promise<CampusTreasuryChange[]> {
    await this.getCampus(id)
    return this.db.all<CampusTreasuryChange>(
      'SELECT * FROM campus_treasury_history WHERE campusId = ? ORDER BY id DESC',
      [id]
    )
  }

  // Departments ------------------------------------------------------------

  private deptSelect = `SELECT d.*, c.name AS campusName,
      (SELECT CAST(COUNT(*) AS INTEGER) FROM courses k WHERE k.departmentId = d.id AND k.archivedAt IS NULL) AS courseCount
    FROM departments d JOIN campuses c ON c.id = d.campusId`

  async listDepartments(campusId?: number, opts?: CatalogListOptions): Promise<Department[]> {
    const hide = notArchivedClause('d', opts?.includeArchived)
    if (campusId !== undefined) {
      await this.getCampus(campusId)
      return this.db.all<Department>(
        `${this.deptSelect} WHERE d.campusId = ?${hide} ORDER BY ${this.ci('d.name')}`,
        [campusId]
      )
    }
    return this.db.all<Department>(
      `${this.deptSelect} WHERE 1=1${hide} ORDER BY ${this.ci('c.name')}, ${this.ci('d.name')}`
    )
  }

  async getDepartment(id: number): Promise<Department> {
    const row = await this.db.get<Department>(`${this.deptSelect} WHERE d.id = ?`, [id])
    if (!row) throw new AcademicError(404, `Department ${id} not found`)
    return row
  }

  async createDepartment(input: unknown): Promise<Department> {
    const body = asObject(input)
    rejectUnknown(body, ['campusId', 'name', 'code'])
    const campusId = parseId(body.campusId, 'campusId')
    const name = reqString(body, 'name', 120, false)!
    const code = reqCode(body, false)!
    const campus = await this.getCampus(campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot add a department to an archived campus')
    }
    const ts = now()
    let id: number
    try {
      id = await this.db.insert(
        'INSERT INTO departments (campusId, name, code, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
        [campusId, name, code, ts, ts]
      )
    } catch (e) {
      translateConstraint(e, 'A department on this campus')
    }
    return this.getDepartment(id)
  }

  async updateDepartment(id: number, input: unknown): Promise<Department> {
    const body = asObject(input)
    rejectUnknown(body, ['campusId', 'name', 'code'])
    const existing = await this.getDepartment(id)
    if (existing.archivedAt) {
      throw new AcademicError(409, 'Cannot edit an archived department; unarchive it first')
    }
    const campusId = body.campusId === undefined ? existing.campusId : parseId(body.campusId, 'campusId')
    if (campusId !== existing.campusId) {
      const campus = await this.getCampus(campusId)
      if (campus.archivedAt) {
        throw new AcademicError(409, 'Cannot move a department to an archived campus')
      }
    }
    const name = reqString(body, 'name', 120, true) ?? existing.name
    const code = reqCode(body, true) ?? existing.code
    try {
      await this.db.run('UPDATE departments SET campusId = ?, name = ?, code = ?, updatedAt = ? WHERE id = ?', [
        campusId,
        name,
        code,
        now(),
        id,
      ])
    } catch (e) {
      translateConstraint(e, 'A department on this campus')
    }
    return this.getDepartment(id)
  }

  async archiveDepartment(id: number): Promise<Department> {
    const existing = await this.getDepartment(id)
    if (existing.archivedAt) return existing
    const ts = now()
    await this.db.transaction(async () => {
      await this.db.run(
        `UPDATE courses SET archivedAt = ?, updatedAt = ?
         WHERE archivedAt IS NULL AND departmentId = ?`,
        [ts, ts, id]
      )
      await this.db.run('UPDATE departments SET archivedAt = ?, updatedAt = ? WHERE id = ?', [ts, ts, id])
    })
    return this.getDepartment(id)
  }

  async unarchiveDepartment(id: number): Promise<Department> {
    const existing = await this.getDepartment(id)
    if (!existing.archivedAt) return existing
    const campus = await this.getCampus(existing.campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot unarchive a department while its campus is archived')
    }
    try {
      await this.db.run('UPDATE departments SET archivedAt = NULL, updatedAt = ? WHERE id = ?', [now(), id])
    } catch (e) {
      translateConstraint(e, 'A department on this campus')
    }
    return this.getDepartment(id)
  }

  // Courses ------------------------------------------------------------------

  private courseSelect = `SELECT k.*, d.name AS departmentName, d.campusId AS campusId
    FROM courses k JOIN departments d ON d.id = k.departmentId`

  async listCourses(departmentId?: number, opts?: CatalogListOptions): Promise<AcademicCourse[]> {
    const hide = notArchivedClause('k', opts?.includeArchived)
    if (departmentId !== undefined) {
      await this.getDepartment(departmentId)
      return this.db.all<AcademicCourse>(
        `${this.courseSelect} WHERE k.departmentId = ?${hide} ORDER BY ${this.ci('k.code')}`,
        [departmentId]
      )
    }
    return this.db.all<AcademicCourse>(
      `${this.courseSelect} WHERE 1=1${hide} ORDER BY ${this.ci('d.name')}, ${this.ci('k.code')}`
    )
  }

  async getCourse(id: number): Promise<AcademicCourse> {
    const row = await this.db.get<AcademicCourse>(`${this.courseSelect} WHERE k.id = ?`, [id])
    if (!row) throw new AcademicError(404, `Course ${id} not found`)
    return row
  }

  async createCourse(input: unknown): Promise<AcademicCourse> {
    const body = asObject(input)
    rejectUnknown(body, ['departmentId', 'name', 'code', 'credits', 'description'])
    const departmentId = parseId(body.departmentId, 'departmentId')
    const name = reqString(body, 'name', 160, false)!
    const code = reqCode(body, false)!
    const credits = optCredits(body) ?? null
    const description = optString(body, 'description', 1000) ?? null
    const department = await this.getDepartment(departmentId)
    if (department.archivedAt) {
      throw new AcademicError(409, 'Cannot add a course to an archived department')
    }
    const ts = now()
    let id: number
    try {
      id = await this.db.insert(
        `INSERT INTO courses (departmentId, name, code, credits, description, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [departmentId, name, code, credits, description, ts, ts]
      )
    } catch (e) {
      translateConstraint(e, 'A course in this department')
    }
    return this.getCourse(id)
  }

  async updateCourse(id: number, input: unknown): Promise<AcademicCourse> {
    const body = asObject(input)
    rejectUnknown(body, ['departmentId', 'name', 'code', 'credits', 'description'])
    const existing = await this.getCourse(id)
    if (existing.archivedAt) {
      throw new AcademicError(409, 'Cannot edit an archived course; unarchive it first')
    }
    const departmentId =
      body.departmentId === undefined ? existing.departmentId : parseId(body.departmentId, 'departmentId')
    if (departmentId !== existing.departmentId) {
      const department = await this.getDepartment(departmentId)
      if (department.archivedAt) {
        throw new AcademicError(409, 'Cannot move a course to an archived department')
      }
    }
    const name = reqString(body, 'name', 160, true) ?? existing.name
    const code = reqCode(body, true) ?? existing.code
    const cr = optCredits(body)
    const credits = cr === undefined ? existing.credits : cr
    const ds = optString(body, 'description', 1000)
    const description = ds === undefined ? existing.description : ds
    try {
      await this.db.run(
        `UPDATE courses SET departmentId = ?, name = ?, code = ?, credits = ?, description = ?, updatedAt = ?
         WHERE id = ?`,
        [departmentId, name, code, credits, description, now(), id]
      )
    } catch (e) {
      translateConstraint(e, 'A course in this department')
    }
    return this.getCourse(id)
  }

  async archiveCourse(id: number): Promise<AcademicCourse> {
    const existing = await this.getCourse(id)
    if (existing.archivedAt) return existing
    const ts = now()
    await this.db.run('UPDATE courses SET archivedAt = ?, updatedAt = ? WHERE id = ?', [ts, ts, id])
    return this.getCourse(id)
  }

  async unarchiveCourse(id: number): Promise<AcademicCourse> {
    const existing = await this.getCourse(id)
    if (!existing.archivedAt) return existing
    const department = await this.getDepartment(existing.departmentId)
    if (department.archivedAt) {
      throw new AcademicError(409, 'Cannot unarchive a course while its department is archived')
    }
    try {
      await this.db.run('UPDATE courses SET archivedAt = NULL, updatedAt = ? WHERE id = ?', [now(), id])
    } catch (e) {
      translateConstraint(e, 'A course in this department')
    }
    return this.getCourse(id)
  }
}
