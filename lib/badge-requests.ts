/**
 * Off-chain badge requests (app database: SQLite, or Postgres when DATABASE_URL is set).
 *
 * A badge request ties one student on a campus to the Algorand wallet that asked for a
 * metaBADGE. The campus verifies the student's identity and that the wallet is theirs, and
 * records that here (walletVerifiedAt / verifiedBy). Approval (lib/badge-request-api.ts) needs a
 * verified request; it never reads a badge app on chain.
 *
 * Rows are never deleted. `issuanceId` points at the active issuance while one exists (claimed
 * on approve, cleared on release), so a request has at most one active issuance.
 */
import type Database from 'better-sqlite3'
import { AcademicError } from './academic-structure'
import { isUniqueViolation, toSqlDb, type SqlDb } from './storage/sql-db'

export interface BadgeRequestRecord {
  id: number
  campusId: number
  /** 48 lowercase hex characters: mC Wallet's badge id when a CourseObject was given, otherwise random. */
  requestHash: string
  studentRowId: number
  walletAddress: string
  /** True when the request hash was checked against a CourseObject and the student hash. */
  hashVerified: boolean
  /** The active (non-released) issuance for this request, if any. */
  issuanceId: number | null
  requestedAt: string
  requestedBy: string | null
  /** When the campus verified the student's identity and that the wallet is theirs. Approve needs it. */
  walletVerifiedAt: string | null
  verifiedBy: string | null
}

type Row = Omit<BadgeRequestRecord, 'hashVerified'> & { hashVerified: number }
const fromRow = (r: Row): BadgeRequestRecord => ({ ...r, hashVerified: r.hashVerified === 1 })

export class BadgeRequestRepo {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  async list(campusId: number): Promise<BadgeRequestRecord[]> {
    const rows = await this.db.all<Row>('SELECT * FROM badge_requests WHERE campusId = ? ORDER BY requestedAt DESC, id DESC', [campusId])
    return rows.map(fromRow)
  }

  async get(id: number): Promise<BadgeRequestRecord> {
    const row = await this.db.get<Row>('SELECT * FROM badge_requests WHERE id = ?', [id])
    if (!row) throw new AcademicError(404, 'Badge request not found')
    return fromRow(row)
  }

  async findByHash(campusId: number, requestHash: string): Promise<BadgeRequestRecord | null> {
    const row = await this.db.get<Row>('SELECT * FROM badge_requests WHERE campusId = ? AND requestHash = ?', [campusId, requestHash])
    return row ? fromRow(row) : null
  }

  async create(input: {
    campusId: number
    requestHash: string
    studentRowId: number
    walletAddress: string
    hashVerified: boolean
    requestedBy?: string | null
    walletVerified: boolean
    /** True when the student filed it from the student portal (one open student-filed request per wallet and campus). */
    studentFiled?: boolean
  }): Promise<BadgeRequestRecord> {
    const at = new Date().toISOString()
    let id: number
    try {
      id = await this.db.insert(
        `INSERT INTO badge_requests
          (campusId, requestHash, studentRowId, walletAddress, hashVerified, requestedAt, requestedBy, walletVerifiedAt, verifiedBy, "studentFiled")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.campusId,
          input.requestHash,
          input.studentRowId,
          input.walletAddress,
          input.hashVerified ? 1 : 0,
          at,
          input.requestedBy ?? null,
          input.walletVerified ? at : null,
          input.walletVerified ? input.requestedBy ?? null : null,
          input.studentFiled ? 1 : 0,
        ]
      )
    } catch (e) {
      if (isUniqueViolation(e) && isOpenWalletIndexViolation(e)) {
        throw new AcademicError(409, 'You already have a badge request waiting with your campus. It is shown under My Badge Requests.')
      }
      if (isUniqueViolation(e)) throw new AcademicError(409, 'A badge request with that hash already exists on this campus')
      throw e
    }
    return this.get(id)
  }

  /** Record that the campus verified the student's identity and wallet. Idempotent: the first verification is kept. */
  async markWalletVerified(id: number, verifiedBy: string | null): Promise<BadgeRequestRecord> {
    await this.db.run(
      'UPDATE badge_requests SET walletVerifiedAt = ?, verifiedBy = ? WHERE id = ? AND walletVerifiedAt IS NULL',
      [new Date().toISOString(), verifiedBy, id]
    )
    return this.get(id)
  }
}

/** True when the unique violation is the partial index that allows one open student-filed request per (campus, wallet). */
export function isOpenWalletIndexViolation(e: unknown): boolean {
  const err = e as { message?: string; constraint?: string } | null
  const text = `${err?.message ?? ''} ${err?.constraint ?? ''}`
  if (text.includes('ux_badge_requests_student_open_wallet')) return true
  // SQLite names the columns, not the index: "UNIQUE constraint failed: badge_requests.campusId, badge_requests.walletAddress".
  // The only other unique index on badge_requests is (campusId, requestHash).
  return /badge_requests\.campusId,\s*badge_requests\.walletAddress/.test(text)
}
