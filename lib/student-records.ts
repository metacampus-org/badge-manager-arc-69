import type Database from 'better-sqlite3'
import algosdk from 'algosdk'
import { AcademicError, nocase, parseId, type CatalogListOptions } from '@/lib/academic-structure'
import { isForeignKeyViolation, isUniqueViolation, toSqlDb, type SqlDb } from '@/lib/storage/sql-db'
import {
  STUDENT_IMPORT_ROW_CAP,
  TREASURY_SEED_NOTE,
  type ImportRowResult,
  type StudentImportResult,
  type StudentRecord,
  type StudentSource,
  type StudentStore,
  type TreasurySeedRecord,
  type UnsignedSeedPayment,
} from '@/lib/storage/student-types'

export {
  STUDENT_IMPORT_ROW_CAP,
  TREASURY_SEED_NOTE,
  DEFAULT_TREASURY_SEED_ALGO,
} from '@/lib/storage/student-types'
export type {
  ImportRowResult,
  StudentImportResult,
  StudentRecord,
  StudentSource,
  StudentStore,
  TreasurySeedRecord,
  UnsignedSeedPayment,
} from '@/lib/storage/student-types'

type Body = Record<string, unknown>

function asObject(body: unknown): Body {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AcademicError(400, 'Request body must be a JSON object')
  }
  return body as Body
}

function reqString(body: Body, field: string, max: number): string {
  const raw = body[field]
  if (raw === undefined || raw === null) throw new AcademicError(400, `${field} is required`)
  if (typeof raw !== 'string') throw new AcademicError(400, `${field} must be a string`)
  const v = raw.trim()
  if (!v) throw new AcademicError(400, `${field} is required`)
  if (v.length > max) throw new AcademicError(400, `${field} must be at most ${max} characters`)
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

function rejectUnknown(body: Body, allowed: string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k))
  if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
}

function now(): string {
  return new Date().toISOString()
}

const STUDENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const HASH_RE = /^[A-Za-z0-9+/_=-]{16,128}$/

export function normalizeStudentId(raw: unknown, field = 'studentId'): string {
  if (typeof raw !== 'string') throw new AcademicError(400, `${field} must be a string`)
  const v = raw.trim()
  if (!v) throw new AcademicError(400, `${field} is required`)
  if (v.length > 64) throw new AcademicError(400, `${field} must be at most 64 characters`)
  if (!STUDENT_ID_RE.test(v)) {
    throw new AcademicError(400, `${field} may only contain letters, numbers, dots, underscores, colons and dashes`)
  }
  return v
}

export function validateStudentHash(raw: unknown, studentId?: string): string {
  if (typeof raw !== 'string') throw new AcademicError(400, 'studentHash must be a string')
  const v = raw.trim()
  if (!v) throw new AcademicError(400, 'studentHash is required')
  if (!HASH_RE.test(v)) {
    throw new AcademicError(400, 'studentHash must be 16–128 characters of letters, numbers or base64')
  }
  // Exact match is always rejected; the contains-check only applies to IDs of 4+ chars
  // so very short IDs (e.g. "A") don't reject a large share of random hashes.
  const hashLower = v.toLowerCase()
  const idLower = studentId ? studentId.toLowerCase() : ''
  if (idLower && (hashLower === idLower || (idLower.length >= 4 && hashLower.includes(idLower)))) {
    throw new AcademicError(400, 'studentHash must not contain or be derived from the Student ID')
  }
  return v
}

export function validateAlgorandAddress(raw: unknown, field = 'walletAddress'): string {
  if (typeof raw !== 'string') throw new AcademicError(400, `${field} must be a string`)
  const v = raw.trim()
  if (!v) throw new AcademicError(400, `${field} is required`)
  if (!algosdk.isValidAddress(v)) {
    throw new AcademicError(400, `${field} must be a valid Algorand address`)
  }
  return v
}

function parseSource(raw: unknown, fallback: StudentSource): StudentSource {
  if (raw === undefined || raw === null || raw === '') return fallback
  if (raw === 'sis_batch' || raw === 'single') return raw
  throw new AcademicError(400, "source must be 'sis_batch' or 'single'")
}

function translateConstraint(err: unknown, what: string): never {
  // SQLite UNIQUE / Postgres 23505 and FOREIGNKEY / 23503 map to the same 409s.
  if (isUniqueViolation(err)) {
    throw new AcademicError(409, what)
  }
  if (isForeignKeyViolation(err)) {
    throw new AcademicError(409, `${what} is still referenced by other records`)
  }
  throw err
}

function notArchivedClause(alias: string, includeArchived?: boolean): string {
  return includeArchived ? '' : ` AND ${alias}.archivedAt IS NULL`
}

function parsePayment(json: string): UnsignedSeedPayment {
  return JSON.parse(json) as UnsignedSeedPayment
}

export function buildUnsignedSeedPayment(opts: {
  from: string
  to: string
  amountMicroAlgos: number
  network: string
}): UnsignedSeedPayment {
  return {
    type: 'pay',
    from: opts.from,
    to: opts.to,
    amountMicroAlgos: opts.amountMicroAlgos,
    amountAlgo: opts.amountMicroAlgos / 1_000_000,
    note: TREASURY_SEED_NOTE,
    network: opts.network,
    signed: false,
    instruction:
      'A human must sign and send this payment in their wallet. The Badge Manager does not hold Treasury keys and will not send it.',
  }
}

const STUDENT_SELECT = `SELECT s.*, c.code AS campusCode, c.name AS campusName
  FROM students s JOIN campuses c ON c.id = s.campusId`

export class StudentRecordsRepo implements StudentStore {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  async listStudents(campusId?: number, opts?: CatalogListOptions): Promise<StudentRecord[]> {
    const hide = notArchivedClause('s', opts?.includeArchived)
    if (campusId !== undefined) {
      await this.requireCampus(campusId)
      return this.db.all<StudentRecord>(
        `${STUDENT_SELECT} WHERE s.campusId = ?${hide} ORDER BY ${nocase(this.db, 's.studentId')}`,
        [campusId]
      )
    }
    return this.db.all<StudentRecord>(
      `${STUDENT_SELECT} WHERE 1=1${hide} ORDER BY ${nocase(this.db, 'c.name')}, ${nocase(this.db, 's.studentId')}`
    )
  }

  async getStudent(id: number): Promise<StudentRecord> {
    const row = await this.db.get<StudentRecord>(`${STUDENT_SELECT} WHERE s.id = ?`, [id])
    if (!row) throw new AcademicError(404, `Student ${id} not found`)
    return row
  }

  async findStudentByCampusStudentId(campusId: number, studentId: string): Promise<StudentRecord | null> {
    // SQLite: `= ? COLLATE NOCASE`; Postgres: lower(s.studentId) = lower(?) (same ASCII case folding).
    const match =
      this.db.dialect === 'postgres' ? 'lower(s.studentId) = lower(?)' : 's.studentId = ? COLLATE NOCASE'
    const row = await this.db.get<StudentRecord>(`${STUDENT_SELECT} WHERE s.campusId = ? AND ${match}`, [
      campusId,
      studentId,
    ])
    return row || null
  }

  async findActiveStudentByWallet(walletAddress: string, campusId?: number): Promise<StudentRecord | null> {
    if (!walletAddress) return null
    if (campusId !== undefined) {
      const row = await this.db.get<StudentRecord>(
        `${STUDENT_SELECT} WHERE s.archivedAt IS NULL AND s.walletAddress = ? AND s.campusId = ?`,
        [walletAddress, campusId]
      )
      return row || null
    }
    const row = await this.db.get<StudentRecord>(
      `${STUDENT_SELECT} WHERE s.archivedAt IS NULL AND s.walletAddress = ?`,
      [walletAddress]
    )
    return row || null
  }

  /** Every active student row linked to this wallet (one per campus), looked up by wallet directly. */
  async listActiveStudentsByWallet(walletAddress: string): Promise<StudentRecord[]> {
    if (!walletAddress) return []
    return this.db.all<StudentRecord>(`${STUDENT_SELECT} WHERE s.archivedAt IS NULL AND s.walletAddress = ?`, [walletAddress])
  }

  private async requireCampus(id: number): Promise<{ id: number; code: string; name: string; archivedAt: string | null }> {
    const row = await this.db.get<{ id: number; code: string; name: string; archivedAt: string | null }>(
      'SELECT id, code, name, archivedAt FROM campuses WHERE id = ?',
      [id]
    )
    if (!row) throw new AcademicError(404, `Campus ${id} not found`)
    return row
  }

  async createStudent(input: unknown): Promise<StudentRecord> {
    const body = asObject(input)
    rejectUnknown(body, ['campusId', 'studentId', 'student_id', 'name', 'studentHash', 'walletAddress', 'source'])
    const campusId = parseId(body.campusId, 'campusId')
    const studentId = normalizeStudentId(body.studentId ?? body.student_id, body.studentId !== undefined ? 'studentId' : 'student_id')
    const name = optString(body, 'name', 120) ?? null
    const campus = await this.requireCampus(campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot add a student to an archived campus')
    }
    const source = parseSource(body.source, 'single')
    let studentHash: string | null = null
    let walletAddress: string | null = null
    let linkedAt: string | null = null
    if (body.studentHash !== undefined || body.walletAddress !== undefined) {
      if (body.studentHash === undefined || body.walletAddress === undefined) {
        throw new AcademicError(400, 'studentHash and walletAddress must be provided together')
      }
      studentHash = validateStudentHash(body.studentHash, studentId)
      walletAddress = validateAlgorandAddress(body.walletAddress)
      linkedAt = now()
    }
    const ts = now()
    let id: number
    try {
      id = await this.db.insert(
        `INSERT INTO students (campusId, studentId, name, studentHash, walletAddress, linkedAt, source, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [campusId, studentId, name, studentHash, walletAddress, linkedAt, source, ts, ts]
      )
    } catch (e) {
      translateConstraint(e, 'A student with that Student ID, hash or wallet already exists on this campus')
    }
    return this.getStudent(id)
  }

  async importStudents(campusId: number, rows: unknown[]): Promise<StudentImportResult> {
    const campus = await this.requireCampus(campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot import students into an archived campus')
    }
    if (!Array.isArray(rows)) {
      throw new AcademicError(400, 'Import body must include a rows array')
    }
    if (rows.length > STUDENT_IMPORT_ROW_CAP) {
      throw new AcademicError(400, `Import is limited to ${STUDENT_IMPORT_ROW_CAP} rows per request`)
    }

    const results: ImportRowResult[] = []
    // One transaction for the batch; each row runs in its own savepoint so a bad row
    // (validation or constraint error) is reported without aborting the rest. Postgres
    // needs the savepoint because any error aborts the enclosing transaction.
    await this.db.transaction(async () => {
      for (const [index, raw] of rows.entries()) {
        try {
          await this.db.savepoint(async () => {
            const body = asObject(raw)
            rejectUnknown(body, ['studentId', 'student_id', 'name'])
            const studentId = normalizeStudentId(
              body.studentId ?? body.student_id,
              body.studentId !== undefined ? 'studentId' : 'student_id'
            )
            const nameIn = optString(body, 'name', 120)
            const existing = await this.findStudentByCampusStudentId(campusId, studentId)
            if (!existing) {
              const created = await this.createStudent({
                campusId,
                studentId,
                name: nameIn === undefined ? null : nameIn,
                source: 'sis_batch',
              })
              results.push({ index, studentId, status: 'created', id: created.id })
              return
            }
            if (nameIn !== undefined && nameIn !== existing.name) {
              const ts = now()
              await this.db.run('UPDATE students SET name = ?, updatedAt = ? WHERE id = ?', [nameIn, ts, existing.id])
              results.push({ index, studentId, status: 'updated', id: existing.id })
              return
            }
            results.push({ index, studentId, status: 'unchanged', id: existing.id })
          })
        } catch (e) {
          const message = e instanceof AcademicError ? e.message : e instanceof Error ? e.message : 'Invalid row'
          const studentId =
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? String((raw as Body).studentId ?? (raw as Body).student_id ?? '')
              : ''
          results.push({ index, studentId, status: 'error', error: message })
        }
      }
    })

    const summary = { created: 0, updated: 0, unchanged: 0, error: 0 }
    for (const r of results) summary[r.status]++
    return { results, summary }
  }

  async linkStudent(id: number, input: unknown): Promise<StudentRecord> {
    const body = asObject(input)
    rejectUnknown(body, ['studentHash', 'walletAddress'])
    const existing = await this.getStudent(id)
    if (existing.archivedAt) {
      throw new AcademicError(409, 'Cannot link an archived student; unarchive them first')
    }
    const studentHash = validateStudentHash(body.studentHash, existing.studentId)
    const walletAddress = validateAlgorandAddress(body.walletAddress)
    if (
      existing.studentHash === studentHash &&
      existing.walletAddress === walletAddress
    ) {
      return existing
    }
    if (existing.studentHash && existing.studentHash !== studentHash) {
      throw new AcademicError(409, 'This student is already linked to a different student hash')
    }
    if (existing.walletAddress && existing.walletAddress !== walletAddress) {
      throw new AcademicError(409, 'This student is already linked to a different wallet')
    }
    const ts = now()
    const linkedAt = existing.linkedAt || ts
    try {
      await this.db.run(
        'UPDATE students SET studentHash = ?, walletAddress = ?, linkedAt = ?, updatedAt = ? WHERE id = ?',
        [studentHash, walletAddress, linkedAt, ts, id]
      )
    } catch (e) {
      translateConstraint(e, 'That student hash or wallet is already linked on this campus')
    }
    return this.getStudent(id)
  }

  async archiveStudent(id: number): Promise<StudentRecord> {
    const existing = await this.getStudent(id)
    if (existing.archivedAt) return existing
    const ts = now()
    await this.db.run('UPDATE students SET archivedAt = ?, updatedAt = ? WHERE id = ?', [ts, ts, id])
    return this.getStudent(id)
  }

  async unarchiveStudent(id: number): Promise<StudentRecord> {
    const existing = await this.getStudent(id)
    if (!existing.archivedAt) return existing
    const campus = await this.requireCampus(existing.campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot unarchive a student while their campus is archived')
    }
    try {
      await this.db.run('UPDATE students SET archivedAt = NULL, updatedAt = ? WHERE id = ?', [now(), id])
    } catch (e) {
      translateConstraint(e, 'A student with that hash or wallet is already active on this campus')
    }
    return this.getStudent(id)
  }

  async listSeedQueue(campusId: number): Promise<StudentRecord[]> {
    await this.requireCampus(campusId)
    return this.db.all<StudentRecord>(
        `${STUDENT_SELECT}
         WHERE s.campusId = ?
           AND s.archivedAt IS NULL
           AND s.studentHash IS NOT NULL
           AND s.walletAddress IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM treasury_seeds t
             WHERE t.campusId = s.campusId AND t.studentHash = s.studentHash
           )
         ORDER BY s.linkedAt ASC, s.id ASC`,
      [campusId]
    )
  }

  async listSeedHistory(campusId: number): Promise<TreasurySeedRecord[]> {
    await this.requireCampus(campusId)
    const rows = await this.db.all<Omit<TreasurySeedRecord, 'payment'> & { paymentJson: string }>(
      `SELECT * FROM treasury_seeds WHERE campusId = ? ORDER BY queuedAt DESC, id DESC`,
      [campusId]
    )
    return rows.map((r) => {
      const { paymentJson, ...rest } = r
      return { ...rest, payment: parsePayment(paymentJson) }
    })
  }

  async queueSeed(
    campusId: number,
    studentId: number,
    input: { treasuryAddress: string; amountMicroAlgos: number; network: string; queuedBy?: string | null }
  ): Promise<TreasurySeedRecord> {
    const campus = await this.requireCampus(campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot queue a seed on an archived campus')
    }
    const student = await this.getStudent(studentId)
    if (student.campusId !== campusId) {
      throw new AcademicError(409, 'That student does not belong to this campus')
    }
    if (student.archivedAt) {
      throw new AcademicError(409, 'Cannot seed an archived student')
    }
    if (!student.studentHash || !student.walletAddress) {
      throw new AcademicError(409, 'Student must be linked to a wallet before seeding')
    }
    const from = validateAlgorandAddress(input.treasuryAddress, 'treasuryAddress')
    if (
      !Number.isInteger(input.amountMicroAlgos) ||
      input.amountMicroAlgos <= 0 ||
      input.amountMicroAlgos > MAX_TREASURY_SEED_MICRO_ALGOS
    ) {
      throw new AcademicError(400, 'amountMicroAlgos must be a positive integer of at most 100 ALGO')
    }
    const payment = buildUnsignedSeedPayment({
      from,
      to: student.walletAddress,
      amountMicroAlgos: input.amountMicroAlgos,
      network: input.network || 'testnet',
    })
    const ts = now()
    let id: number
    try {
      id = await this.db.insert(
        `INSERT INTO treasury_seeds
          (campusId, studentRowId, studentHash, walletAddress, amountMicroAlgos, note, queuedAt, queuedBy, paymentJson)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          campusId,
          student.id,
          student.studentHash,
          student.walletAddress,
          input.amountMicroAlgos,
          TREASURY_SEED_NOTE,
          ts,
          input.queuedBy ?? null,
          JSON.stringify(payment),
        ]
      )
    } catch (e) {
      translateConstraint(e, 'This student hash already has a seed on this campus')
    }
    const row = (await this.db.get<Omit<TreasurySeedRecord, 'payment'> & { paymentJson: string }>(
      'SELECT * FROM treasury_seeds WHERE id = ?',
      [id]
    ))!
    const { paymentJson, ...rest } = row
    return { ...rest, payment: parsePayment(paymentJson) }
  }
}

/** Upper bound for any queued seed payment (100 ALGO), matching TREASURY_SEED_ALGO's cap. */
export const MAX_TREASURY_SEED_MICRO_ALGOS = 100_000_000

/** Parse CSV (RFC 4180 style, header row required). Quoted fields may contain commas,
 *  doubled quotes and newlines. Supports student_id/studentId and optional name. */
export function parseStudentCsv(text: string): Record<string, string>[] {
  const raw = text.replace(/^\uFEFF/, '')
  if (!raw.trim()) throw new AcademicError(400, 'CSV body is empty')
  const records = parseCsvRecords(raw).filter((r) => r.some((c) => c.trim().length > 0))
  if (records.length < 2) throw new AcademicError(400, 'CSV must include a header and at least one row')
  const headers = records[0].map((h) => h.trim())
  if (!headers.some((h) => h === 'studentId' || h === 'student_id')) {
    throw new AcademicError(400, 'CSV must include a studentId or student_id column')
  }
  return records.slice(1).map((cols) => {
    const row: Record<string, string> = {}
    headers.forEach((h, i) => {
      row[h] = cols[i] ?? ''
    })
    return row
  })
}

function parseCsvRecords(text: string): string[][] {
  const records: string[][] = []
  let row: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cur)
      cur = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cur)
      records.push(row)
      row = []
      cur = ''
    } else {
      cur += ch
    }
  }
  if (inQuotes) throw new AcademicError(400, 'CSV has an unterminated quoted field')
  if (cur.length > 0 || row.length > 0) {
    row.push(cur)
    records.push(row)
  }
  return records
}
