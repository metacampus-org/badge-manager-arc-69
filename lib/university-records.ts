/**
 * University sign-ups and transcripts behind the async SqlDb layer.
 *
 * One repository, two backends (like the catalog, student and badge-issuance stores):
 *   - SQLite (local default): tables are created by ensureUniversitySqliteSchema (called by SQLiteService).
 *   - Postgres/Neon (when DATABASE_URL is set): tables come from lib/storage/postgres-schema.ts.
 * Record shapes, validation and error messages are identical on both. Nothing here sends email:
 * the Resend notification stays in lib/signup-notify.ts and the routes.
 *
 * Legacy browser/local-file storage (data/storage.json via /api/storage/*, localStorage) is a
 * dev-only path, disabled in production, and is not touched here.
 */
import crypto from 'crypto'
import type Database from 'better-sqlite3'
import { isValidEduEmail, EDU_EMAIL_ERROR } from './edu-email'
import { isUniqueViolation, toSqlDb, type SqlDb, type PgSqlDb } from './storage/sql-db'

export interface Course {
  name: string
  grade: string
  date: string
}

export interface TranscriptRecord {
  id?: number
  studentAddress: string
  universityAddress: string
  courses: Course[]
  hash: string
  ipfs_cid?: string
  createdAt: string
  updatedAt: string
}

export interface UniversitySignupRecord {
  id?: number
  walletAddress?: string | null
  institutionName: string
  contactName?: string | null
  contactTitle?: string | null
  contactEmail: string
  contactPhone?: string | null
  institutionWebsite: string
  verificationDocuments?: string[]
  status: 'pending' | 'approved' | 'rejected'
  submittedAt: string
  reviewedAt?: string
  reviewedBy?: string
  rejectionReason?: string
}

type SignupRow = Omit<UniversitySignupRecord, 'verificationDocuments'> & { verificationDocuments: string | null }
type TranscriptRow = Omit<TranscriptRecord, 'courses'> & { courses: string }

function signupFromRow(row: SignupRow): UniversitySignupRecord {
  return { ...row, verificationDocuments: row.verificationDocuments ? JSON.parse(row.verificationDocuments) : undefined }
}

function transcriptFromRow(row: TranscriptRow): TranscriptRecord {
  return { ...row, courses: JSON.parse(row.courses) }
}


/** Thrown when a second pending sign-up for the same email is refused. Message matches the API 409. */
export class PendingSignupExistsError extends Error {
  readonly existingRequestId: number
  constructor(existingRequestId: number) {
    super('A pending signup request already exists for this .edu email address')
    this.name = 'PendingSignupExistsError'
    this.existingRequestId = existingRequestId
  }
}

/** Group pending sign-up ids that share a lowercased email. Never returns or logs the emails. */
export function groupPendingEmailDuplicateIds(rows: Array<{ id?: number; contactEmail?: string | null }>): number[][] {
  const byEmail = new Map<string, number[]>()
  for (const row of rows) {
    if (row.id == null || !row.contactEmail) continue
    const key = String(row.contactEmail).trim().toLowerCase()
    const ids = byEmail.get(key)
    if (ids) ids.push(Number(row.id))
    else byEmail.set(key, [Number(row.id)])
  }
  return [...byEmail.values()]
    .map((ids) => [...new Set(ids)].sort((a, b) => a - b))
    .filter((ids) => ids.length > 1)
    .sort((a, b) => a[0] - b[0])
}

/** "ids 11, 12; 20, 21, 22" — ids only, no emails. */
export function formatPendingEmailDuplicateSets(sets: number[][]): string {
  return sets.map((ids) => ids.join(', ')).join('; ')
}

export function pendingEmailDuplicatesError(sets: number[][]): Error {
  const n = sets.length
  return new Error(
    `Cannot add a unique index on pending sign-up emails: ${n} duplicate set${n === 1 ? '' : 's'} (ids ${formatPendingEmailDuplicateSets(sets)}). Resolve the duplicates first. No rows were changed.`
  )
}

async function universitySignupsTableExists(db: SqlDb): Promise<boolean> {
  if (db.dialect === 'postgres' && 'rawQuery' in db) {
    const r = await (db as PgSqlDb).rawQuery(`SELECT to_regclass('university_signups') IS NOT NULL AS present`)
    return Boolean(r.rows[0]?.present)
  }
  const r = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'university_signups'`
  )
  return Number(r?.n) > 0
}

async function transcriptsTableExists(db: SqlDb): Promise<boolean> {
  if (db.dialect === 'postgres' && 'rawQuery' in db) {
    const r = await (db as PgSqlDb).rawQuery(`SELECT to_regclass('transcripts') IS NOT NULL AS present`)
    return Boolean(r.rows[0]?.present)
  }
  const r = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'transcripts'`
  )
  return Number(r?.n) > 0
}

/** Pending-email duplicate sets on an already-migrated store. Empty when the table is missing. */
export async function findPendingEmailDuplicateSets(db: SqlDb): Promise<number[][]> {
  if (!(await universitySignupsTableExists(db))) return []
  const rows = await db.all<{ id: number; contactEmail: string }>(
    `SELECT id, contactEmail FROM university_signups WHERE status = 'pending'`
  )
  return groupPendingEmailDuplicateIds(rows)
}

/** Same grouping from a raw SQLite file (source of an import, or ensureUniversitySqliteSchema). */
export function findPendingEmailDuplicateSetsFromSqlite(source: Database.Database): number[][] {
  const present = source.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'university_signups'`).get() as { name?: string } | undefined
  if (!present) return []
  const rows = source.prepare(`SELECT id, contactEmail FROM university_signups WHERE status = 'pending'`).all() as Array<{ id: number; contactEmail: string }>
  return groupPendingEmailDuplicateIds(rows)
}

/**
 * Before creating ux_signups_pending_email: throw if duplicate pending rows already exist.
 * Names the conflicting ids grouped by set, never the emails, and does not delete or alter rows.
 */
export async function assertNoPendingEmailDuplicates(db: SqlDb): Promise<void> {
  const sets = await findPendingEmailDuplicateSets(db)
  if (sets.length) throw pendingEmailDuplicatesError(sets)
}

const UX_SIGNUPS_PENDING_EMAIL = `CREATE UNIQUE INDEX IF NOT EXISTS ux_signups_pending_email ON university_signups (lower(contactEmail)) WHERE status = 'pending'`

// ---------------------------------------------------------------------------
// SQLite schema (moved here from SQLiteService so tests and the importer share it)
// ---------------------------------------------------------------------------

/** Idempotent: transcripts and university_signups tables, the older-schema migrations, and indexes. */
export function ensureUniversitySqliteSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      studentAddress TEXT UNIQUE NOT NULL,
      universityAddress TEXT NOT NULL,
      courses TEXT NOT NULL,
      hash TEXT NOT NULL,
      ipfs_cid TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `)

  // walletAddress is optional for walletless signups
  db.exec(`
    CREATE TABLE IF NOT EXISTS university_signups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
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
    )
  `)

  // Migrate older university_signups tables: walletAddress NOT NULL, or missing contact columns.
  const columns = db.prepare('PRAGMA table_info(university_signups)').all() as Array<{ name: string; notnull: number }>
  const colMap = new Map(columns.map((c) => [c.name, c]))
  const walletCol = colMap.get('walletAddress')

  if (walletCol && walletCol.notnull === 1) {
    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TABLE university_signups_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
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
        )
      `)
      const selectCols = [
        'id',
        'walletAddress',
        'institutionName',
        colMap.has('contactName') ? 'contactName' : 'NULL AS contactName',
        colMap.has('contactTitle') ? 'contactTitle' : 'NULL AS contactTitle',
        'contactEmail',
        colMap.has('contactPhone') ? 'contactPhone' : 'NULL AS contactPhone',
        'institutionWebsite',
        'verificationDocuments',
        'status',
        'submittedAt',
        'reviewedAt',
        'reviewedBy',
        'rejectionReason',
      ].join(', ')
      db.exec(`
        INSERT INTO university_signups_migrated (
          id, walletAddress, institutionName, contactName, contactTitle,
          contactEmail, contactPhone, institutionWebsite, verificationDocuments,
          status, submittedAt, reviewedAt, reviewedBy, rejectionReason
        )
        SELECT ${selectCols} FROM university_signups
      `)
      db.exec('DROP TABLE university_signups')
      db.exec('ALTER TABLE university_signups_migrated RENAME TO university_signups')
    })
    migrate()
  } else {
    if (!colMap.has('contactName')) db.exec('ALTER TABLE university_signups ADD COLUMN contactName TEXT')
    if (!colMap.has('contactTitle')) db.exec('ALTER TABLE university_signups ADD COLUMN contactTitle TEXT')
    if (!colMap.has('contactPhone')) db.exec('ALTER TABLE university_signups ADD COLUMN contactPhone TEXT')
  }

  db.exec('CREATE INDEX IF NOT EXISTS idx_transcripts_student ON transcripts(studentAddress)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_signups_wallet ON university_signups(walletAddress)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_signups_email ON university_signups(contactEmail)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_signups_status ON university_signups(status)')

  const pendingDups = findPendingEmailDuplicateSetsFromSqlite(db)
  if (pendingDups.length) throw pendingEmailDuplicatesError(pendingDups)
  db.exec(UX_SIGNUPS_PENDING_EMAIL)
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export class UniversityRecordsRepo {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  /** SHA-256 of a string (or of JSON for anything else). */
  generateHash(data: unknown): string {
    const jsonString = typeof data === 'string' ? data : JSON.stringify(data)
    return crypto.createHash('sha256').update(jsonString).digest('hex')
  }

  private validateTranscriptRecord(record: Partial<TranscriptRecord>): void {
    if (!record.studentAddress) throw new Error('Student address is required')
    if (!record.universityAddress) throw new Error('University address is required')
    if (!record.courses || !Array.isArray(record.courses)) throw new Error('Courses must be an array')
    record.courses.forEach((course, index) => {
      if (!course.name || !course.grade || !course.date) {
        throw new Error(`Course at index ${index} is missing required fields (name, grade, date)`)
      }
    })
  }

  private validateSignupRecord(record: Partial<UniversitySignupRecord>): void {
    if (!record.institutionName) throw new Error('Institution name is required')
    if (!record.contactEmail) throw new Error('Contact email is required')
    if (!record.institutionWebsite) throw new Error('Institution website is required')
    if (!isValidEduEmail(record.contactEmail)) throw new Error(EDU_EMAIL_ERROR)
    try {
      const parsed = new URL(record.institutionWebsite)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Invalid protocol')
    } catch {
      throw new Error('Invalid website URL format')
    }
  }

  // ---- Transcripts -----------------------------------------------------------

  /** Create a transcript. A second one for the same student address throws "Transcript already exists…". */
  async createTranscript(data: Omit<TranscriptRecord, 'id' | 'hash' | 'createdAt' | 'updatedAt'>): Promise<TranscriptRecord> {
    this.validateTranscriptRecord(data)
    const now = new Date().toISOString()
    const hash = this.generateHash({
      studentAddress: data.studentAddress,
      universityAddress: data.universityAddress,
      courses: data.courses,
    })
    try {
      const id = await this.db.insert(
        `INSERT INTO transcripts (studentAddress, universityAddress, courses, hash, ipfs_cid, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [data.studentAddress, data.universityAddress, JSON.stringify(data.courses), hash, data.ipfs_cid || null, now, now]
      )
      return { id, ...data, hash, createdAt: now, updatedAt: now }
    } catch (error) {
      // SQLITE_CONSTRAINT_UNIQUE and Postgres 23505 mean the same thing here.
      if (isUniqueViolation(error)) {
        throw new Error(`Transcript already exists for student address: ${data.studentAddress}`)
      }
      throw error
    }
  }

  async getTranscript(studentAddress: string): Promise<TranscriptRecord | null> {
    if (!studentAddress) throw new Error('Student address is required')
    const row = await this.db.get<TranscriptRow>('SELECT * FROM transcripts WHERE studentAddress = ?', [studentAddress])
    return row ? transcriptFromRow(row) : null
  }

  /** Update inside one transaction; on Postgres the row is locked (FOR UPDATE) so concurrent updates do not lose courses. */
  async updateTranscript(studentAddress: string, updates: Partial<TranscriptRecord>): Promise<TranscriptRecord> {
    if (!studentAddress) throw new Error('Student address is required')
    return this.db.transaction(async () => {
      const existing = await this.lockedTranscript(studentAddress)
      if (!existing) throw new Error(`Transcript not found for student address: ${studentAddress}`)
      return this.applyTranscriptUpdate(existing, studentAddress, updates)
    })
  }

  /** Append a course to an existing transcript (read-modify-write under one transaction and row lock). */
  async addCourse(studentAddress: string, course: Course): Promise<TranscriptRecord> {
    if (!studentAddress) throw new Error('Student address is required')
    if (!course.name || !course.grade || !course.date) throw new Error('Course must have name, grade, and date')
    return this.db.transaction(async () => {
      const existing = await this.lockedTranscript(studentAddress)
      if (!existing) throw new Error(`Transcript not found for student address: ${studentAddress}`)
      return this.applyTranscriptUpdate(existing, studentAddress, { courses: [...existing.courses, course] })
    })
  }

  private async lockedTranscript(studentAddress: string): Promise<TranscriptRecord | null> {
    const lock = this.db.dialect === 'postgres' ? ' FOR UPDATE' : ''
    const row = await this.db.get<TranscriptRow>(`SELECT * FROM transcripts WHERE studentAddress = ?${lock}`, [studentAddress])
    return row ? transcriptFromRow(row) : null
  }

  private async applyTranscriptUpdate(existing: TranscriptRecord, studentAddress: string, updates: Partial<TranscriptRecord>): Promise<TranscriptRecord> {
    const updatedData = { ...existing, ...updates }
    this.validateTranscriptRecord(updatedData)
    const now = new Date().toISOString()
    const hash = this.generateHash({
      studentAddress: updatedData.studentAddress,
      universityAddress: updatedData.universityAddress,
      courses: updatedData.courses,
    })
    await this.db.run(
      `UPDATE transcripts SET universityAddress = ?, courses = ?, hash = ?, ipfs_cid = ?, updatedAt = ? WHERE studentAddress = ?`,
      [updatedData.universityAddress, JSON.stringify(updatedData.courses), hash, updatedData.ipfs_cid || null, now, studentAddress]
    )
    return { ...updatedData, hash, updatedAt: now }
  }

  // ---- University sign-ups ---------------------------------------------------

  /**
   * Store a pending sign-up and return its id. A second pending request for the same email
   * (case-insensitive) throws PendingSignupExistsError. Check and insert run in one transaction;
   * on Postgres an advisory xact lock on the email is taken first, and a unique-index 23505 is
   * re-read after rollback and mapped to the same error.
   */
  async createSignupRequest(data: Omit<UniversitySignupRecord, 'id' | 'status' | 'submittedAt'>): Promise<number> {
    this.validateSignupRecord(data)
    const email = data.contactEmail.trim().toLowerCase()
    const now = new Date().toISOString()
    const params = [
      data.walletAddress || null,
      data.institutionName,
      data.contactName || null,
      data.contactTitle || null,
      email,
      data.contactPhone || null,
      data.institutionWebsite,
      data.verificationDocuments ? JSON.stringify(data.verificationDocuments) : null,
      now,
    ]
    try {
      return await this.db.transaction(async () => {
        if (this.db.dialect === 'postgres') {
          await this.db.get('SELECT pg_advisory_xact_lock(691605, hashtext(lower(?))) AS locked', [email])
        }
        const existing = await this.db.get<{ id: number }>(
          `SELECT id FROM university_signups WHERE lower(contactEmail) = lower(?) AND status = 'pending' ORDER BY id ASC`,
          [email]
        )
        if (existing) throw new PendingSignupExistsError(Number(existing.id))
        return this.db.insert(
          `INSERT INTO university_signups
            (walletAddress, institutionName, contactName, contactTitle, contactEmail, contactPhone,
             institutionWebsite, verificationDocuments, status, submittedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          params
        )
      })
    } catch (error) {
      if (error instanceof PendingSignupExistsError) throw error
      if (isUniqueViolation(error)) {
        const pending = (await this.getSignupsByEmail(email)).find((s) => s.status === 'pending')
        if (pending?.id != null) throw new PendingSignupExistsError(Number(pending.id))
      }
      throw error
    }
  }

  async getSignupRequest(id: number): Promise<UniversitySignupRecord | null> {
    if (!id || id <= 0) throw new Error('Valid signup request ID is required')
    const row = await this.db.get<SignupRow>('SELECT * FROM university_signups WHERE id = ?', [id])
    return row ? signupFromRow(row) : null
  }

  /** All sign-ups (newest first), optionally filtered by status. */
  async getPendingSignups(status?: 'pending' | 'approved' | 'rejected'): Promise<UniversitySignupRecord[]> {
    const rows = status
      ? await this.db.all<SignupRow>('SELECT * FROM university_signups WHERE status = ? ORDER BY submittedAt DESC, id DESC', [status])
      : await this.db.all<SignupRow>('SELECT * FROM university_signups ORDER BY submittedAt DESC, id DESC')
    return rows.map(signupFromRow)
  }

  /** pending → approved or rejected, once. The status check and the write are one atomic UPDATE. */
  async updateSignupStatus(id: number, status: 'approved' | 'rejected', reviewedBy: string, rejectionReason?: string): Promise<void> {
    if (!id || id <= 0) throw new Error('Valid signup request ID is required')
    if (!reviewedBy) throw new Error('Reviewer address is required')
    if (status === 'rejected' && !rejectionReason) throw new Error('Rejection reason is required when rejecting a request')

    const existing = await this.getSignupRequest(id)
    if (!existing) throw new Error(`Signup request not found with ID: ${id}`)
    if (existing.status !== 'pending') throw new Error(`Cannot update signup request that is already ${existing.status}`)

    const res = await this.db.run(
      `UPDATE university_signups SET status = ?, reviewedAt = ?, reviewedBy = ?, rejectionReason = ?
       WHERE id = ? AND status = 'pending'`,
      [status, new Date().toISOString(), reviewedBy, rejectionReason || null, id]
    )
    if (res.changes !== 1) {
      // Lost a race with another reviewer: report the state it left behind.
      const now = await this.getSignupRequest(id)
      throw new Error(`Cannot update signup request that is already ${now?.status ?? 'reviewed'}`)
    }
  }

  async getSignupsByWallet(walletAddress: string): Promise<UniversitySignupRecord[]> {
    if (!walletAddress) throw new Error('Wallet address is required')
    const rows = await this.db.all<SignupRow>('SELECT * FROM university_signups WHERE walletAddress = ? ORDER BY submittedAt DESC, id DESC', [walletAddress])
    return rows.map(signupFromRow)
  }

  /** Case-insensitive contact email match. */
  async getSignupsByEmail(contactEmail: string): Promise<UniversitySignupRecord[]> {
    if (!contactEmail) throw new Error('Contact email is required')
    const rows = await this.db.all<SignupRow>(
      'SELECT * FROM university_signups WHERE LOWER(contactEmail) = LOWER(?) ORDER BY submittedAt DESC, id DESC',
      [contactEmail.trim()]
    )
    return rows.map(signupFromRow)
  }

  async getStats(): Promise<{ transcripts: number; signups: number; pendingSignups: number }> {
    const n = async (sql: string, p: string[] = []) => Number((await this.db.get<{ count: number }>(sql, p))?.count ?? 0)
    return {
      transcripts: await n('SELECT COUNT(*) AS count FROM transcripts'),
      signups: await n('SELECT COUNT(*) AS count FROM university_signups'),
      pendingSignups: await n('SELECT COUNT(*) AS count FROM university_signups WHERE status = ?', ['pending']),
    }
  }
}

// ---------------------------------------------------------------------------
// One-off import: existing SQLite rows → another store (Postgres/Neon)
// ---------------------------------------------------------------------------

export interface ImportCounts {
  read: number
  inserted: number
  skipped: number
  failed: number
  conflicts: number
}
export interface UniversityImportResult {
  signups: ImportCounts
  transcripts: ImportCounts
  dryRun: boolean
  /** Tables that do not exist on the target. Set only by --dry-run (which never creates them). */
  wouldCreate?: { university_signups: boolean; transcripts: boolean }
  failures: string[]
  /** Same-id rows whose contents differ (field names only, no values). */
  conflicts: string[]
  /** Duplicate pending-email sets (row ids only, never emails) in the source and, if readable, the target. */
  pendingEmailDuplicates: { source: number[][]; target: number[][] | null }
}

const SIGNUP_COLS = [
  'id', 'walletAddress', 'institutionName', 'contactName', 'contactTitle', 'contactEmail', 'contactPhone',
  'institutionWebsite', 'verificationDocuments', 'status', 'submittedAt', 'reviewedAt', 'reviewedBy', 'rejectionReason',
] as const
const TRANSCRIPT_COLS = ['id', 'studentAddress', 'universityAddress', 'courses', 'hash', 'ipfs_cid', 'createdAt', 'updatedAt'] as const

function selectExisting(source: Database.Database, table: string, cols: readonly string[]): Record<string, unknown>[] {
  const present = new Set((source.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name))
  if (present.size === 0) return []
  const list = cols.map((c) => (present.has(c) ? c : `NULL AS ${c}`)).join(', ')
  return source.prepare(`SELECT ${list} FROM ${table} ORDER BY id`).all() as Record<string, unknown>[]
}

function emptyCounts(read: number): ImportCounts {
  return { read, inserted: 0, skipped: 0, failed: 0, conflicts: 0 }
}

function normalizeImportValue(col: string, v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null
  if (col === 'verificationDocuments' || col === 'courses') {
    if (typeof v === 'string') {
      try {
        return JSON.stringify(JSON.parse(v))
      } catch {
        return v
      }
    }
    return JSON.stringify(v)
  }
  return String(v)
}

/** Field names whose stored values differ. Never includes the values (they may be PII). */
export function differingImportFields(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  cols: readonly string[]
): string[] {
  return cols.filter((c) => c !== 'id' && normalizeImportValue(c, source[c]) !== normalizeImportValue(c, target[c]))
}

const asParam = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'number' || typeof v === 'string' ? v : String(v))

/** Message printed when a real (non-dry-run) import is refused because of pending-email duplicates. */
export const IMPORT_REFUSED_PENDING_EMAIL_DUPLICATES =
  'Refusing to import while pending-email duplicate sets exist (ids only above). No rows were written and the schema was not changed.'

/**
 * CLI report lines for an import result.
 *   - `dryRun: true` prefixes lines with "DRY RUN: " and keeps the usual "inserted" / "skipped" counts.
 *   - `refused: true` is a real import that did not write: no DRY RUN: prefix, and counts say
 *     "would insert" / "would skip" instead of "inserted" / "skipped".
 *   - otherwise (a real import that ran) keeps "inserted" / "skipped" and no prefix.
 */
export function formatImportReport(r: UniversityImportResult, opts: { dryRun?: boolean; refused?: boolean } = {}): string[] {
  const prefix = opts.dryRun ? 'DRY RUN: ' : ''
  const countsJson = (c: ImportCounts) =>
    opts.refused
      ? JSON.stringify({
          read: c.read,
          'would insert': c.inserted,
          'would skip': c.skipped,
          failed: c.failed,
          conflicts: c.conflicts,
        })
      : JSON.stringify(c)
  const lines: string[] = []
  if (r.wouldCreate) {
    const missing = [
      r.wouldCreate.university_signups ? 'university_signups' : '',
      r.wouldCreate.transcripts ? 'transcripts' : '',
    ].filter(Boolean)
    if (missing.length) lines.push(`${prefix}would-create: ${missing.join(', ')}`)
  }
  lines.push(`${prefix}sign-ups: ${countsJson(r.signups)}`)
  lines.push(`${prefix}transcripts: ${countsJson(r.transcripts)}`)
  if (r.pendingEmailDuplicates.source.length) {
    lines.push(`${prefix}pending-email duplicate set(s) in the source: ids ${formatPendingEmailDuplicateSets(r.pendingEmailDuplicates.source)}`)
  }
  if (r.pendingEmailDuplicates.target && r.pendingEmailDuplicates.target.length) {
    lines.push(`${prefix}pending-email duplicate set(s) in the target: ids ${formatPendingEmailDuplicateSets(r.pendingEmailDuplicates.target)}`)
  }
  for (const c of r.conflicts) lines.push(`${prefix}conflict: ${c}`)
  for (const f of r.failures) lines.push(`failed: ${f}`)
  return lines
}

/**
 * Copy sign-ups and transcripts from an existing SQLite database into `target`, keeping their ids
 * (request ids appear in emails). Safe to run repeatedly: identical existing rows (same id) are
 * skipped; a same-id row whose contents differ is a conflict (field names only, never overwritten).
 * Each write runs in its own savepoint, so one bad row is reported and the rest still import.
 * The source is only read. On Postgres the id sequences are moved past the highest imported id.
 *
 * `dryRun` reports counts and writes nothing, including no schema setup. If the tables are missing
 * it sets `wouldCreate`. It also reports pending-email duplicate sets in the source and, when the
 * target tables already exist, in the target (row ids only, no emails).
 */

export async function importUniversityRecords(
  target: SqlDb,
  source: Database.Database,
  opts: { dryRun?: boolean } = {}
): Promise<UniversityImportResult> {
  const signupRows = selectExisting(source, 'university_signups', SIGNUP_COLS)
  const transcriptRows = selectExisting(source, 'transcripts', TRANSCRIPT_COLS)
  const result: UniversityImportResult = {
    signups: emptyCounts(signupRows.length),
    transcripts: emptyCounts(transcriptRows.length),
    dryRun: !!opts.dryRun,
    failures: [],
    conflicts: [],
    pendingEmailDuplicates: {
      source: groupPendingEmailDuplicateIds(signupRows.filter((r) => String(r.status ?? '') === 'pending')),
      target: null,
    },
  }

  const signupsExist = await universitySignupsTableExists(target)
  const transcriptsExist = await transcriptsTableExists(target)

  if (signupsExist) {
    result.pendingEmailDuplicates.target = await findPendingEmailDuplicateSets(target)
  }

  if (opts.dryRun) {
    if (!signupsExist || !transcriptsExist) {
      result.wouldCreate = { university_signups: !signupsExist, transcripts: !transcriptsExist }
    }
    const classify = async (
      table: 'university_signups' | 'transcripts',
      cols: readonly string[],
      rows: Record<string, unknown>[],
      counts: ImportCounts,
      exists: boolean,
      extraConflict?: (row: Record<string, unknown>) => Promise<string | null>
    ) => {
      if (!exists) {
        counts.inserted = rows.length
        return
      }
      for (const row of rows) {
        const hit = await target.get<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = ?`, [Number(row.id)])
        if (!hit) {
          const extra = extraConflict ? await extraConflict(row) : null
          if (extra) {
            counts.conflicts++
            result.conflicts.push(extra)
          } else {
            counts.inserted++
          }
          continue
        }
        const diffs = differingImportFields(row, hit, cols)
        if (diffs.length) {
          counts.conflicts++
          result.conflicts.push(`${table} id ${String(row.id)}: fields differ (${diffs.join(', ')})`)
        } else {
          counts.skipped++
        }
      }
    }
    await classify('university_signups', SIGNUP_COLS, signupRows, result.signups, signupsExist, async (row) => {
      if (String(row.status ?? '') !== 'pending') return null
      const pend = await target.get<{ id: number }>(
        `SELECT id FROM university_signups WHERE lower(contactEmail) = lower(?) AND status = 'pending' AND id != ?`,
        [String(row.contactEmail ?? ''), Number(row.id)]
      )
      return pend ? `university_signups id ${String(row.id)}: pending email already held by id ${pend.id}` : null
    })
    await classify('transcripts', TRANSCRIPT_COLS, transcriptRows, result.transcripts, transcriptsExist, async (row) => {
      const hit = await target.get<{ id: number }>(
        `SELECT id FROM transcripts WHERE studentAddress = ? AND id != ?`,
        [String(row.studentAddress ?? ''), Number(row.id)]
      )
      return hit ? `transcripts id ${String(row.id)}: studentAddress already held by id ${hit.id}` : null
    })
    return result
  }

  // Refuse to write when the unique pending-email index could not be created, or the source
  // already has duplicate pending rows that would violate it. Nothing is inserted.
  if (result.pendingEmailDuplicates.source.length || (result.pendingEmailDuplicates.target && result.pendingEmailDuplicates.target.length)) {
    return result
  }
  if (!signupsExist || !transcriptsExist) {
    throw new Error('Target is missing university_signups or transcripts; create the schema before importing')
  }

  const copy = async (
    table: 'university_signups' | 'transcripts',
    cols: readonly string[],
    rows: Record<string, unknown>[],
    counts: ImportCounts,
    extraConflict?: (row: Record<string, unknown>) => Promise<string | null>
  ) => {
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    for (const row of rows) {
      try {
        await target.savepoint(async () => {
          const existing = await target.get<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = ?`, [Number(row.id)])
          if (existing) {
            const diffs = differingImportFields(row, existing, cols)
            if (diffs.length) {
              counts.conflicts++
              result.conflicts.push(`${table} id ${String(row.id)}: fields differ (${diffs.join(', ')})`)
            } else {
              counts.skipped++
            }
            return
          }
          const extra = extraConflict ? await extraConflict(row) : null
          if (extra) {
            counts.conflicts++
            result.conflicts.push(extra)
            return
          }
          await target.run(sql, cols.map((c) => asParam(row[c])))
          counts.inserted++
        })
      } catch (e) {
        counts.failed++
        result.failures.push(`${table} id ${String(row.id)}: ${e instanceof Error ? e.message.split('\n')[0] : 'insert failed'}`)
      }
    }
  }

  await target.transaction(async () => {
    await copy('university_signups', SIGNUP_COLS, signupRows, result.signups, async (row) => {
      if (String(row.status ?? '') !== 'pending') return null
      const pend = await target.get<{ id: number }>(
        `SELECT id FROM university_signups WHERE lower(contactEmail) = lower(?) AND status = 'pending'`,
        [String(row.contactEmail ?? '')]
      )
      return pend ? `university_signups id ${String(row.id)}: pending email already held by id ${pend.id}` : null
    })
    await copy('transcripts', TRANSCRIPT_COLS, transcriptRows, result.transcripts, async (row) => {
      const hit = await target.get<{ id: number }>(`SELECT id FROM transcripts WHERE studentAddress = ?`, [String(row.studentAddress ?? '')])
      return hit ? `transcripts id ${String(row.id)}: studentAddress already held by id ${hit.id}` : null
    })
    if (target.dialect === 'postgres') {
      for (const table of ['university_signups', 'transcripts']) {
        await target.get(
          `SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${table}), false) AS next`
        )
      }
    }
  })
  return result
}
