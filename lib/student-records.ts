import type Database from 'better-sqlite3'
import algosdk from 'algosdk'
import { AcademicError, parseId, type CatalogListOptions } from '@/lib/academic-structure'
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
  const code = (err as { code?: string })?.code || ''
  if (code === 'SQLITE_CONSTRAINT_UNIQUE') {
    throw new AcademicError(409, what)
  }
  if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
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
  constructor(private db: Database.Database) {}

  listStudents(campusId?: number, opts?: CatalogListOptions): StudentRecord[] {
    const hide = notArchivedClause('s', opts?.includeArchived)
    if (campusId !== undefined) {
      this.requireCampus(campusId)
      return this.db
        .prepare(`${STUDENT_SELECT} WHERE s.campusId = ?${hide} ORDER BY s.studentId COLLATE NOCASE`)
        .all(campusId) as StudentRecord[]
    }
    return this.db
      .prepare(`${STUDENT_SELECT} WHERE 1=1${hide} ORDER BY c.name COLLATE NOCASE, s.studentId COLLATE NOCASE`)
      .all() as StudentRecord[]
  }

  getStudent(id: number): StudentRecord {
    const row = this.db.prepare(`${STUDENT_SELECT} WHERE s.id = ?`).get(id) as StudentRecord | undefined
    if (!row) throw new AcademicError(404, `Student ${id} not found`)
    return row
  }

  findStudentByCampusStudentId(campusId: number, studentId: string): StudentRecord | null {
    const row = this.db
      .prepare(`${STUDENT_SELECT} WHERE s.campusId = ? AND s.studentId = ? COLLATE NOCASE`)
      .get(campusId, studentId) as StudentRecord | undefined
    return row || null
  }

  findActiveStudentByWallet(walletAddress: string, campusId?: number): StudentRecord | null {
    if (!walletAddress) return null
    if (campusId !== undefined) {
      const row = this.db
        .prepare(
          `${STUDENT_SELECT} WHERE s.archivedAt IS NULL AND s.walletAddress = ? AND s.campusId = ?`
        )
        .get(walletAddress, campusId) as StudentRecord | undefined
      return row || null
    }
    const row = this.db
      .prepare(`${STUDENT_SELECT} WHERE s.archivedAt IS NULL AND s.walletAddress = ?`)
      .get(walletAddress) as StudentRecord | undefined
    return row || null
  }

  private requireCampus(id: number): { id: number; code: string; name: string; archivedAt: string | null } {
    const row = this.db
      .prepare('SELECT id, code, name, archivedAt FROM campuses WHERE id = ?')
      .get(id) as { id: number; code: string; name: string; archivedAt: string | null } | undefined
    if (!row) throw new AcademicError(404, `Campus ${id} not found`)
    return row
  }

  createStudent(input: unknown): StudentRecord {
    const body = asObject(input)
    rejectUnknown(body, ['campusId', 'studentId', 'student_id', 'name', 'studentHash', 'walletAddress', 'source'])
    const campusId = parseId(body.campusId, 'campusId')
    const studentId = normalizeStudentId(body.studentId ?? body.student_id, body.studentId !== undefined ? 'studentId' : 'student_id')
    const name = optString(body, 'name', 120) ?? null
    const campus = this.requireCampus(campusId)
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
    try {
      const r = this.db
        .prepare(
          `INSERT INTO students (campusId, studentId, name, studentHash, walletAddress, linkedAt, source, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(campusId, studentId, name, studentHash, walletAddress, linkedAt, source, ts, ts)
      return this.getStudent(Number(r.lastInsertRowid))
    } catch (e) {
      translateConstraint(e, 'A student with that Student ID, hash or wallet already exists on this campus')
    }
  }

  importStudents(campusId: number, rows: unknown[]): StudentImportResult {
    const campus = this.requireCampus(campusId)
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
    const run = this.db.transaction(() => {
      rows.forEach((raw, index) => {
        try {
          const body = asObject(raw)
          rejectUnknown(body, ['studentId', 'student_id', 'name'])
          const studentId = normalizeStudentId(
            body.studentId ?? body.student_id,
            body.studentId !== undefined ? 'studentId' : 'student_id'
          )
          const nameIn = optString(body, 'name', 120)
          const existing = this.findStudentByCampusStudentId(campusId, studentId)
          if (!existing) {
            const created = this.createStudent({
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
            this.db.prepare('UPDATE students SET name = ?, updatedAt = ? WHERE id = ?').run(nameIn, ts, existing.id)
            results.push({ index, studentId, status: 'updated', id: existing.id })
            return
          }
          results.push({ index, studentId, status: 'unchanged', id: existing.id })
        } catch (e) {
          const message = e instanceof AcademicError ? e.message : e instanceof Error ? e.message : 'Invalid row'
          const studentId =
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? String((raw as Body).studentId ?? (raw as Body).student_id ?? '')
              : ''
          results.push({ index, studentId, status: 'error', error: message })
        }
      })
    })
    run()

    const summary = { created: 0, updated: 0, unchanged: 0, error: 0 }
    for (const r of results) summary[r.status]++
    return { results, summary }
  }

  linkStudent(id: number, input: unknown): StudentRecord {
    const body = asObject(input)
    rejectUnknown(body, ['studentHash', 'walletAddress'])
    const existing = this.getStudent(id)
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
      this.db
        .prepare(
          'UPDATE students SET studentHash = ?, walletAddress = ?, linkedAt = ?, updatedAt = ? WHERE id = ?'
        )
        .run(studentHash, walletAddress, linkedAt, ts, id)
    } catch (e) {
      translateConstraint(e, 'That student hash or wallet is already linked on this campus')
    }
    return this.getStudent(id)
  }

  archiveStudent(id: number): StudentRecord {
    const existing = this.getStudent(id)
    if (existing.archivedAt) return existing
    const ts = now()
    this.db.prepare('UPDATE students SET archivedAt = ?, updatedAt = ? WHERE id = ?').run(ts, ts, id)
    return this.getStudent(id)
  }

  unarchiveStudent(id: number): StudentRecord {
    const existing = this.getStudent(id)
    if (!existing.archivedAt) return existing
    const campus = this.requireCampus(existing.campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot unarchive a student while their campus is archived')
    }
    try {
      this.db.prepare('UPDATE students SET archivedAt = NULL, updatedAt = ? WHERE id = ?').run(now(), id)
    } catch (e) {
      translateConstraint(e, 'A student with that hash or wallet is already active on this campus')
    }
    return this.getStudent(id)
  }

  listSeedQueue(campusId: number): StudentRecord[] {
    this.requireCampus(campusId)
    return this.db
      .prepare(
        `${STUDENT_SELECT}
         WHERE s.campusId = ?
           AND s.archivedAt IS NULL
           AND s.studentHash IS NOT NULL
           AND s.walletAddress IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM treasury_seeds t
             WHERE t.campusId = s.campusId AND t.studentHash = s.studentHash
           )
         ORDER BY s.linkedAt ASC, s.id ASC`
      )
      .all(campusId) as StudentRecord[]
  }

  listSeedHistory(campusId: number): TreasurySeedRecord[] {
    this.requireCampus(campusId)
    const rows = this.db
      .prepare(
        `SELECT * FROM treasury_seeds WHERE campusId = ? ORDER BY queuedAt DESC, id DESC`
      )
      .all(campusId) as Array<Omit<TreasurySeedRecord, 'payment'> & { paymentJson: string }>
    return rows.map((r) => {
      const { paymentJson, ...rest } = r
      return { ...rest, payment: parsePayment(paymentJson) }
    })
  }

  queueSeed(
    campusId: number,
    studentId: number,
    input: { treasuryAddress: string; amountMicroAlgos: number; network: string; queuedBy?: string | null }
  ): TreasurySeedRecord {
    const campus = this.requireCampus(campusId)
    if (campus.archivedAt) {
      throw new AcademicError(409, 'Cannot queue a seed on an archived campus')
    }
    const student = this.getStudent(studentId)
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
    try {
      const r = this.db
        .prepare(
          `INSERT INTO treasury_seeds
            (campusId, studentRowId, studentHash, walletAddress, amountMicroAlgos, note, queuedAt, queuedBy, paymentJson)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          campusId,
          student.id,
          student.studentHash,
          student.walletAddress,
          input.amountMicroAlgos,
          TREASURY_SEED_NOTE,
          ts,
          input.queuedBy ?? null,
          JSON.stringify(payment)
        )
      const row = this.db
        .prepare('SELECT * FROM treasury_seeds WHERE id = ?')
        .get(Number(r.lastInsertRowid)) as Omit<TreasurySeedRecord, 'payment'> & { paymentJson: string }
      const { paymentJson, ...rest } = row
      return { ...rest, payment: parsePayment(paymentJson) }
    } catch (e) {
      translateConstraint(e, 'This student hash already has a seed on this campus')
    }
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
