/**
 * Badge issuance: approve an on-chain badge request and queue the unsigned
 * ARC-69 mint and delivery (proposal v3).
 *
 * Nothing here signs or sends. The Badge Manager builds and stores the
 * transactions; a human signs them with the issuer wallet. Agents never hold
 * issuer or Treasury keys.
 *
 * Lifecycle (no revocation, no delete, no unfreeze):
 *   mint_queued      approve built the ARC-69 note and the unsigned acfg create
 *   delivery_queued  the human-signed mint's ASA id was recorded; the unsigned
 *                    3-transaction delivery group is ready:
 *                      [0] axfer issuer -> student, 1 unit
 *                      [1] afrz freeze the student's holding (frozen = true)
 *                      [2] acfg clear freeze AND manager (reserve, clawback stay empty)
 *                    The afrz must precede the acfg: once freeze is empty nobody
 *                    can freeze or unfreeze, so the holding stays frozen for good.
 *
 * The student must already have opted in to the ASA (signed in mC Wallet,
 * paid for by the Treasury seed) before the delivery group is sent.
 */
import algosdk from 'algosdk'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AcademicError, parseId } from './academic-structure'

export const BADGE_NOTE_SCHEMA = 'metabadge/1' as const
export const BADGE_UNIT_NAME = 'mBADGE' as const
/** ARC-69 notes must fit in the 1 KB note field. */
export const MAX_BADGE_NOTE_BYTES = 1024
export const REQUEST_HASH_RE = /^[0-9a-f]{48}$/
const TERM_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,31}$/

export type IssuanceStatus = 'mint_queued' | 'delivery_queued'

export interface Arc69Note {
  standard: 'arc69'
  description: string
  external_url?: string
  mime_type?: string
  properties: {
    schema: typeof BADGE_NOTE_SCHEMA
    institution_id: string
    course_id: string
    term: string
    request_id: string
    slo_sha256: string
    slo: string[]
  }
}

export interface UnsignedMint {
  type: 'acfg'
  action: 'create'
  from: string
  total: 1
  decimals: 0
  defaultFrozen: false
  unitName: string
  assetName: string
  manager: string
  freeze: string
  reserve: ''
  clawback: ''
  noteJson: string
  noteBytes: number
  network: string
  signed: false
  instruction: string
}

export type UnsignedDeliveryStep =
  | { index: 0; type: 'axfer'; from: string; to: string; assetId: number; amount: 1 }
  | { index: 1; type: 'afrz'; from: string; target: string; assetId: number; frozen: true }
  | { index: 2; type: 'acfg'; from: string; assetId: number; manager: ''; freeze: ''; reserve: ''; clawback: '' }

export interface UnsignedDeliveryGroup {
  atomic: true
  network: string
  signed: false
  steps: UnsignedDeliveryStep[]
  instruction: string
}

export interface BadgeIssuanceRecord {
  id: number
  campusId: number
  requestHash: string
  studentRowId: number
  courseId: number
  walletAddress: string
  issuerAddress: string
  term: string
  hashVerified: boolean
  status: IssuanceStatus
  note: Arc69Note
  mint: UnsignedMint
  asaId: number | null
  delivery: UnsignedDeliveryGroup | null
  network: string
  approvedAt: string
  approvedBy: string | null
  mintRecordedAt: string | null
  mintRecordedBy: string | null
}

/** The CourseObject mC Wallet hashes into the request id (BadgeID.swift). */
export interface CourseObject {
  slo: string
  curriculum_id: string
  institution_id: string
  course: string
  term: string
  student_hash: string
}

// ---------------------------------------------------------------------------
// Pure builders
// ---------------------------------------------------------------------------

/** Canonical JSON: sorted keys, no whitespace, UTF-8, slashes not escaped (matches BadgeID.swift). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

/** mC Wallet's badge id: first 48 lowercase hex chars of sha256(canonical CourseObject). */
export function badgeRequestId(course: CourseObject): string {
  return sha256Hex(canonicalJson(course)).slice(0, 48)
}

export function validateRequestHash(raw: unknown): string {
  if (typeof raw !== 'string') throw new AcademicError(400, 'requestHash must be a string')
  const v = raw.trim().toLowerCase()
  if (!REQUEST_HASH_RE.test(v)) throw new AcademicError(400, 'requestHash must be 48 lowercase hex characters')
  return v
}

export function validateTerm(raw: unknown): string {
  if (typeof raw !== 'string' || !TERM_RE.test(raw.trim())) {
    throw new AcademicError(400, 'term must be 1–32 characters (letters, numbers, space, . _ : -)')
  }
  return raw.trim()
}

export function validateSlo(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== 'string')) {
    throw new AcademicError(400, 'slo must be an array of strings')
  }
  return (raw as string[]).map((s) => s.trim()).filter(Boolean)
}

export function buildArc69Note(input: {
  institutionId: string
  courseCode: string
  courseName: string
  term: string
  requestHash: string
  slo: string[]
  externalUrl?: string
}): { note: Arc69Note; json: string; bytes: number } {
  const note: Arc69Note = {
    standard: 'arc69',
    description: `metaBADGE: ${input.courseCode} ${input.courseName}`.slice(0, 200),
    ...(input.externalUrl ? { external_url: input.externalUrl } : {}),
    properties: {
      schema: BADGE_NOTE_SCHEMA,
      institution_id: input.institutionId,
      course_id: `${input.institutionId}:${input.courseCode}`,
      term: input.term,
      request_id: input.requestHash,
      slo_sha256: sha256Hex(canonicalJson(input.slo)),
      slo: input.slo,
    },
  }
  const json = JSON.stringify(note)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > MAX_BADGE_NOTE_BYTES) {
    throw new AcademicError(
      400,
      `ARC-69 note is ${bytes} bytes; the limit is ${MAX_BADGE_NOTE_BYTES}. Shorten the SLO text.`
    )
  }
  return { note, json, bytes }
}

function assetNameFor(courseCode: string): string {
  // ASA names are at most 32 bytes.
  let name = courseCode
  while (Buffer.byteLength(name, 'utf8') > 32) name = name.slice(0, -1)
  return name
}

export function buildUnsignedMint(opts: {
  issuer: string
  courseCode: string
  noteJson: string
  network: string
}): UnsignedMint {
  return {
    type: 'acfg',
    action: 'create',
    from: opts.issuer,
    total: 1,
    decimals: 0,
    defaultFrozen: false,
    unitName: BADGE_UNIT_NAME,
    assetName: assetNameFor(opts.courseCode),
    manager: opts.issuer,
    freeze: opts.issuer,
    reserve: '',
    clawback: '',
    noteJson: opts.noteJson,
    noteBytes: Buffer.byteLength(opts.noteJson, 'utf8'),
    network: opts.network,
    signed: false,
    instruction:
      'A human signs this ASA create with the issuer wallet. Clawback is never set. Record the new ASA id afterwards to queue delivery.',
  }
}

export function buildUnsignedDeliveryGroup(opts: {
  issuer: string
  student: string
  assetId: number
  network: string
}): UnsignedDeliveryGroup {
  return {
    atomic: true,
    network: opts.network,
    signed: false,
    steps: [
      { index: 0, type: 'axfer', from: opts.issuer, to: opts.student, assetId: opts.assetId, amount: 1 },
      { index: 1, type: 'afrz', from: opts.issuer, target: opts.student, assetId: opts.assetId, frozen: true },
      { index: 2, type: 'acfg', from: opts.issuer, assetId: opts.assetId, manager: '', freeze: '', reserve: '', clawback: '' },
    ],
    instruction:
      'The student must opt in first. A human signs all three with the issuer wallet as one atomic group, in this order: transfer, freeze, then clear freeze and manager. After it confirms nobody can unfreeze, change or destroy the badge.',
  }
}

/** Real algosdk transactions for the mint (unsigned). For wallets and simulation. */
export function mintTxn(mint: UnsignedMint, params: algosdk.SuggestedParams): algosdk.Transaction {
  return algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: mint.from,
    total: 1,
    decimals: 0,
    defaultFrozen: false,
    unitName: mint.unitName,
    assetName: mint.assetName,
    manager: mint.manager,
    freeze: mint.freeze,
    reserve: undefined,
    clawback: undefined,
    note: new TextEncoder().encode(mint.noteJson),
    suggestedParams: params,
  })
}

/** Real algosdk transactions for the delivery group (unsigned, group id assigned). */
export function deliveryTxns(group: UnsignedDeliveryGroup, params: algosdk.SuggestedParams): algosdk.Transaction[] {
  const [send, freeze, lock] = group.steps
  if (send.type !== 'axfer' || freeze.type !== 'afrz' || lock.type !== 'acfg') {
    throw new AcademicError(500, 'Delivery group is out of order')
  }
  const txns = [
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: send.from,
      receiver: send.to,
      amount: 1,
      assetIndex: send.assetId,
      suggestedParams: params,
    }),
    algosdk.makeAssetFreezeTxnWithSuggestedParamsFromObject({
      sender: freeze.from,
      assetIndex: freeze.assetId,
      freezeTarget: freeze.target,
      frozen: true,
      suggestedParams: params,
    }),
    algosdk.makeAssetConfigTxnWithSuggestedParamsFromObject({
      sender: lock.from,
      assetIndex: lock.assetId,
      manager: undefined,
      reserve: undefined,
      freeze: undefined,
      clawback: undefined,
      strictEmptyAddressChecking: false,
      suggestedParams: params,
    }),
  ]
  algosdk.assignGroupID(txns)
  return txns
}

export function encodeUnsigned(txns: algosdk.Transaction[]): string[] {
  return txns.map((t) => Buffer.from(algosdk.encodeUnsignedTransaction(t)).toString('base64'))
}

// ---------------------------------------------------------------------------
// Store (SQLite; same table shape for the Postgres adapter)
// ---------------------------------------------------------------------------

type Row = Omit<BadgeIssuanceRecord, 'note' | 'mint' | 'delivery' | 'hashVerified'> & {
  noteJson: string
  mintJson: string
  deliveryJson: string | null
  hashVerified: number
}

function fromRow(r: Row): BadgeIssuanceRecord {
  const { noteJson, mintJson, deliveryJson, hashVerified, ...rest } = r
  return {
    ...rest,
    hashVerified: hashVerified === 1,
    note: JSON.parse(noteJson) as Arc69Note,
    mint: JSON.parse(mintJson) as UnsignedMint,
    delivery: deliveryJson ? (JSON.parse(deliveryJson) as UnsignedDeliveryGroup) : null,
  }
}

function now(): string {
  return new Date().toISOString()
}

export class BadgeIssuanceRepo {
  constructor(private db: Database.Database) {}

  list(campusId: number): BadgeIssuanceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM badge_issuances WHERE campusId = ? ORDER BY approvedAt DESC, id DESC')
      .all(campusId) as Row[]
    return rows.map(fromRow)
  }

  get(id: number): BadgeIssuanceRecord {
    const row = this.db.prepare('SELECT * FROM badge_issuances WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new AcademicError(404, 'Badge issuance not found')
    return fromRow(row)
  }

  findByRequest(campusId: number, requestHash: string): BadgeIssuanceRecord | null {
    const row = this.db
      .prepare('SELECT * FROM badge_issuances WHERE campusId = ? AND requestHash = ?')
      .get(campusId, requestHash) as Row | undefined
    return row ? fromRow(row) : null
  }

  /** Approve a request: store the note and unsigned mint. One issuance per request per campus. */
  approve(input: {
    campusId: number
    requestHash: string
    studentRowId: number
    courseId: number
    walletAddress: string
    issuerAddress: string
    term: string
    hashVerified: boolean
    note: Arc69Note
    mint: UnsignedMint
    network: string
    approvedBy?: string | null
  }): BadgeIssuanceRecord {
    if (this.findByRequest(input.campusId, input.requestHash)) {
      throw new AcademicError(409, 'This badge request is already approved on this campus')
    }
    const r = this.db
      .prepare(
        `INSERT INTO badge_issuances
          (campusId, requestHash, studentRowId, courseId, walletAddress, issuerAddress, term, hashVerified,
           status, noteJson, mintJson, network, approvedAt, approvedBy)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'mint_queued', ?, ?, ?, ?, ?)`
      )
      .run(
        input.campusId,
        input.requestHash,
        input.studentRowId,
        input.courseId,
        input.walletAddress,
        input.issuerAddress,
        input.term,
        input.hashVerified ? 1 : 0,
        JSON.stringify(input.note),
        JSON.stringify(input.mint),
        input.network,
        now(),
        input.approvedBy ?? null
      )
    return this.get(Number(r.lastInsertRowid))
  }

  /** Record the ASA id of the human-signed mint and queue the unsigned delivery group. */
  recordMint(id: number, rawAsaId: unknown, recordedBy?: string | null): BadgeIssuanceRecord {
    const existing = this.get(id)
    const asaId = parseId(rawAsaId, 'asaId')
    if (existing.status !== 'mint_queued') {
      if (existing.asaId === asaId) return existing
      throw new AcademicError(409, 'This badge already has an ASA id recorded; it cannot be changed')
    }
    const taken = this.db.prepare('SELECT id FROM badge_issuances WHERE asaId = ?').get(asaId)
    if (taken) throw new AcademicError(409, 'That ASA id is already recorded for another badge')
    const delivery = buildUnsignedDeliveryGroup({
      issuer: existing.issuerAddress,
      student: existing.walletAddress,
      assetId: asaId,
      network: existing.network,
    })
    this.db
      .prepare(
        `UPDATE badge_issuances SET status = 'delivery_queued', asaId = ?, deliveryJson = ?, mintRecordedAt = ?, mintRecordedBy = ?
         WHERE id = ? AND status = 'mint_queued'`
      )
      .run(asaId, JSON.stringify(delivery), now(), recordedBy ?? null, id)
    return this.get(id)
  }
}
