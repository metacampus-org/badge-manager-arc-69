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
import { isUniqueViolation, toSqlDb, type SqlDb } from './storage/sql-db'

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

  /** Store a pending sign-up and return its id. */
  async createSignupRequest(data: Omit<UniversitySignupRecord, 'id' | 'status' | 'submittedAt'>): Promise<number> {
    this.validateSignupRecord(data)
    const now = new Date().toISOString()
    return this.db.insert(
      `INSERT INTO university_signups
        (walletAddress, institutionName, contactName, contactTitle, contactEmail, contactPhone,
         institutionWebsite, verificationDocuments, status, submittedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [
        data.walletAddress || null,
        data.institutionName,
        data.contactName || null,
        data.contactTitle || null,
        data.contactEmail,
        data.contactPhone || null,
        data.institutionWebsite,
        data.verificationDocuments ? JSON.stringify(data.verificationDocuments) : null,
        now,
      ]
    )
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
}
export interface UniversityImportResult {
  signups: ImportCounts
  transcripts: ImportCounts
  dryRun: boolean
  failures: string[]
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

/**
 * Copy sign-ups and transcripts from an existing SQLite database into `target`, keeping their ids
 * (request ids appear in emails). Safe to run repeatedly: rows that already exist (same id or same
 * student address) are skipped with ON CONFLICT DO NOTHING, and each row runs in its own savepoint,
 * so one bad row is reported and the rest still import. The source is only read. On Postgres the
 * id sequences are moved past the highest imported id. `dryRun` reports counts and writes nothing.
 */
export async function importUniversityRecords(
  target: SqlDb,
  source: Database.Database,
  opts: { dryRun?: boolean } = {}
): Promise<UniversityImportResult> {
  const signupRows = selectExisting(source, 'university_signups', SIGNUP_COLS)
  const transcriptRows = selectExisting(source, 'transcripts', TRANSCRIPT_COLS)
  const result: UniversityImportResult = {
    signups: { read: signupRows.length, inserted: 0, skipped: 0, failed: 0 },
    transcripts: { read: transcriptRows.length, inserted: 0, skipped: 0, failed: 0 },
    dryRun: !!opts.dryRun,
    failures: [],
  }
  const param = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'number' || typeof v === 'string' ? v : String(v))

  const copy = async (table: 'university_signups' | 'transcripts', cols: readonly string[], rows: Record<string, unknown>[], counts: ImportCounts) => {
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`
    for (const row of rows) {
      try {
        await target.savepoint(async () => {
          const r = await target.run(sql, cols.map((c) => param(row[c])))
          if (r.changes === 1) counts.inserted++
          else counts.skipped++
        })
      } catch (e) {
        counts.failed++
        result.failures.push(`${table} id ${String(row.id)}: ${e instanceof Error ? e.message.split('\n')[0] : 'insert failed'}`)
      }
    }
  }

  if (opts.dryRun) {
    // Count what an import would add, without writing: rows whose id or student address is already there are skipped.
    for (const row of signupRows) {
      const hit = await target.get('SELECT id FROM university_signups WHERE id = ?', [Number(row.id)])
      if (hit) result.signups.skipped++
      else result.signups.inserted++
    }
    for (const row of transcriptRows) {
      const hit = await target.get('SELECT id FROM transcripts WHERE id = ? OR studentAddress = ?', [Number(row.id), String(row.studentAddress)])
      if (hit) result.transcripts.skipped++
      else result.transcripts.inserted++
    }
    return result
  }

  await target.transaction(async () => {
    await copy('university_signups', SIGNUP_COLS, signupRows, result.signups)
    await copy('transcripts', TRANSCRIPT_COLS, transcriptRows, result.transcripts)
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
