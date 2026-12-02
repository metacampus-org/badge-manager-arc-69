/**
 * Badge issuance: approve an on-chain badge request and queue the unsigned seal group
 * that turns a blank mC Token into a metaBADGE.
 *
 * Nothing here signs or sends. The Badge Manager builds and stores the transactions; a human
 * signs them with the issuer wallet. Agents never hold issuer or Treasury keys.
 *
 * Flow (no revocation, no delete, no unfreeze):
 *   1. The Treasury pre-mints blank mC Tokens (blank-mc-tokens.ts): total 1, decimals 0, no note.
 *   2. Approving a request reserves ONE available blank mC Token for that campus/issuer
 *      (atomically) and stores the unsigned seal group, status `seal_queued`:
 *        [0] acfg  reconfigure the reserved blank mC Token with the ARC-69 note (the seal:
 *                  student hash, course, session_asa, SLOs, request id, term, institution).
 *                  Restates manager, freeze, clawback = issuer exactly as at the blank mint
 *                  (an acfg that omits a role clears it), reserve stays empty.
 *        [1] axfer 1 unit issuer -> student (the student must already be opted in)
 *        [2] afrz  freeze the student's holding (frozen = true)
 *      One atomic group, all sent by the issuer.
 *   3. After a human signs and sends it, POST .../sealed records the txId: status `sealed`.
 *      When algod or the indexer is reachable, the txId must be a confirmed group of
 *      [acfg on that ASA from the issuer with the note, axfer 1 to the student, afrz frozen].
 *      A mismatch is 409. If the node is unreachable, the seal is recorded as not
 *      chain-verified, with a notice. Only a sealed token is called a metaBADGE.
 *   4. POST .../release (admin-only, never deletes): a `seal_queued` issuance that was never
 *      sealed returns its reserved blank mC Token to the pool as available and is marked
 *      `released` (releasedAt / releasedBy). The same request can then be approved again
 *      (partial unique index ignores released rows). A sealed issuance returns 409.
 *
 * INTERIM, TESTNET ONLY (see issuance-network.ts): manager, freeze and clawback stay = Treasury.
 * On TestNet the Treasury can still edit the note or unfreeze. This is a known gap. The seal
 * does NOT clear manager, freeze or clawback.
 * TODO(George): lost-wallet reissue = a clawback restricted to moving the badge to the same
 * student's new wallet. Clearing the manager would make clawback permanent and close that
 * decision. MainNet is blocked and not targeted this release; account recovery and reissue are pending next release.
 *
 * Terminology: a course is taught as one or more sessions per term. The per-session SLO text
 * ASA is the session ASA (`session_asa` in the note). An approved SLO or curriculum change
 * takes effect in the next session of the same course.
 */
import algosdk from 'algosdk'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AcademicError, parseId } from './academic-structure'
import { assertNotMainnet, assertNotMainnetParams } from './issuance-network'
import { isUniqueViolation, toSqlDb, type SqlDb } from './storage/sql-db'

export const BADGE_NOTE_SCHEMA = 'metabadge/1' as const
/** ARC-69 notes must fit in the 1 KB note field. */
export const MAX_BADGE_NOTE_BYTES = 1024
export const REQUEST_HASH_RE = /^[0-9a-f]{48}$/
const TERM_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,31}$/
const TX_ID_RE = /^[A-Z2-7]{52}$/
export const SEAL_NOT_INDEXED_MESSAGE = 'The seal transaction is not indexed yet, retry shortly'

export type IssuanceStatus = 'seal_queued' | 'sealed' | 'released'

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
    student_hash: string
    session_asa: number
    slo_sha256: string
    slo: string[]
  }
}

export type UnsignedSealStep =
  | {
      index: 0
      type: 'acfg'
      from: string
      assetId: number
      manager: string
      freeze: string
      clawback: string
      reserve: ''
      noteJson: string
      noteBytes: number
    }
  | { index: 1; type: 'axfer'; from: string; to: string; assetId: number; amount: 1 }
  | { index: 2; type: 'afrz'; from: string; target: string; assetId: number; frozen: true }

export interface UnsignedSealGroup {
  atomic: true
  network: string
  signed: false
  steps: UnsignedSealStep[]
  instruction: string
}

export interface BadgeIssuanceRecord {
  id: number
  campusId: number
  requestHash: string
  studentRowId: number
  courseId: number
  sessionAsa: number
  walletAddress: string
  issuerAddress: string
  term: string
  hashVerified: boolean
  status: IssuanceStatus
  note: Arc69Note
  /** ASA id of the reserved blank mC Token (becomes the metaBADGE once sealed). */
  asaId: number
  seal: UnsignedSealGroup
  network: string
  approvedAt: string
  approvedBy: string | null
  sealTxId: string | null
  sealedAt: string | null
  sealedBy: string | null
  sealChainVerified: boolean
  releasedAt: string | null
  releasedBy: string | null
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

export function validateSessionAsa(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new AcademicError(400, 'sessionAsa must be a positive integer ASA id')
  }
  return raw
}

/**
 * The plain 409 for approving a request that already has an active issuance on this campus.
 * A `sealed` issuance is a metaBADGE and can never be approved again; a `seal_queued` one is
 * waiting for its seal group to be signed (record the seal, or release the blank mC Token first).
 * Released issuances do not block a new approval.
 */
export function alreadyApprovedMessage(status: IssuanceStatus | null | undefined): string {
  if (status === 'sealed') {
    return 'Already approved and sealed: the metaBADGE for this badge request is sealed on this campus, so it cannot be approved again.'
  }
  return 'Already approved: this badge request is waiting for its seal group to be signed. Record the seal, or release the blank mC Token before approving again.'
}

/** Internal marker: a 409 raised inside the approve transaction that must be re-checked once it has rolled back. */
type ApproveRaceError = AcademicError & { raceCheck?: true }
const ALREADY_APPROVED_PLACEHOLDER = 'already approved (race)'
function raceCheckError(e: AcademicError): ApproveRaceError {
  const r = e as ApproveRaceError
  r.raceCheck = true
  return r
}

export function alreadyApprovedError(existing: Pick<BadgeIssuanceRecord, 'id' | 'status'> | null): AcademicError {
  return new AcademicError(
    409,
    alreadyApprovedMessage(existing?.status),
    existing ? { issuanceId: existing.id, status: existing.status } : undefined
  )
}

export function validateTxId(raw: unknown): string {
  if (typeof raw !== 'string' || !TX_ID_RE.test(raw.trim())) {
    throw new AcademicError(400, 'txId must be a 52-character Algorand transaction id')
  }
  return raw.trim()
}

export function buildArc69Note(input: {
  institutionId: string
  courseCode: string
  courseName: string
  term: string
  requestHash: string
  studentHash: string
  sessionAsa: number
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
      student_hash: input.studentHash,
      session_asa: input.sessionAsa,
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

/**
 * The unsigned seal group for one reserved blank mC Token. Order matters:
 * [0] acfg (note) then [1] axfer then [2] afrz. Refuses on MainNet.
 * The acfg restates manager, freeze and clawback = issuer, exactly as at the blank mint,
 * because an acfg that omits a role clears it. Reserve stays empty.
 */
export function buildUnsignedSealGroup(opts: {
  issuer: string
  student: string
  assetId: number
  noteJson: string
  network: string
}): UnsignedSealGroup {
  assertNotMainnet(opts.network)
  return {
    atomic: true,
    network: opts.network,
    signed: false,
    steps: [
      {
        index: 0,
        type: 'acfg',
        from: opts.issuer,
        assetId: opts.assetId,
        manager: opts.issuer,
        freeze: opts.issuer,
        // TODO(George): lost-wallet reissue = clawback restricted to the same student's new wallet.
        // Do not clear clawback or manager until that is decided (see issuance-network.ts).
        clawback: opts.issuer,
        reserve: '',
        noteJson: opts.noteJson,
        noteBytes: Buffer.byteLength(opts.noteJson, 'utf8'),
      },
      { index: 1, type: 'axfer', from: opts.issuer, to: opts.student, assetId: opts.assetId, amount: 1 },
      { index: 2, type: 'afrz', from: opts.issuer, target: opts.student, assetId: opts.assetId, frozen: true },
    ],
    instruction:
      'The student must opt in first. A human signs all three with the issuer wallet as one atomic group, in this order: seal the blank mC Token with its ARC-69 note, transfer it to the student, freeze the student holding. After it confirms, record the transaction id. Interim TestNet only: the Treasury keeps manager, freeze and clawback.',
  }
}

/** Real algosdk transactions for the seal group (unsigned, one group id). For wallets and simulation. */
export function sealTxns(group: UnsignedSealGroup, params: algosdk.SuggestedParams): algosdk.Transaction[] {
  assertNotMainnet(group.network)
  assertNotMainnetParams(params)
  const [seal, send, freeze] = group.steps
  if (seal?.type !== 'acfg' || send?.type !== 'axfer' || freeze?.type !== 'afrz') {
    throw new AcademicError(500, 'Seal group is out of order')
  }
  const txns = [
    algosdk.makeAssetConfigTxnWithSuggestedParamsFromObject({
      sender: seal.from,
      assetIndex: seal.assetId,
      manager: seal.manager,
      freeze: seal.freeze,
      clawback: seal.clawback,
      reserve: undefined,
      note: new TextEncoder().encode(seal.noteJson),
      strictEmptyAddressChecking: false,
      suggestedParams: params,
    }),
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
  ]
  algosdk.assignGroupID(txns)
  return txns
}

export function encodeUnsigned(txns: algosdk.Transaction[]): string[] {
  return txns.map((t) => Buffer.from(algosdk.encodeUnsignedTransaction(t)).toString('base64'))
}

/** What the optional on-chain check reads about a recorded seal group (injected; no network in unit tests). */
export interface SealTxnOnChain {
  type: string
  from: string
  assetId: number | null
  note?: string | null
  to?: string | null
  amount?: number | bigint
  target?: string | null
  frozen?: boolean
  manager?: string | null
  freeze?: string | null
  clawback?: string | null
  reserve?: string | null
}

export interface SealGroupOnChain {
  confirmed: boolean
  txId: string
  transactions: SealTxnOnChain[]
  /** True when the indexer returned 404 / no transaction (may still be lagging). */
  notFound?: boolean
}

/** Returns the reasons a recorded txId is not the expected seal group (empty list = OK). */
export function sealGroupProblems(
  info: SealGroupOnChain,
  expected: { txId: string; issuer: string; student: string; assetId: number; noteJson: string }
): string[] {
  const problems: string[] = []
  if (!info.confirmed) problems.push('the transaction is not confirmed')
  if (info.transactions.length !== 3) {
    problems.push('the group must contain exactly 3 transactions')
    return problems
  }
  const [acfg, axfer, afrz] = info.transactions
  if (acfg.type !== 'acfg') problems.push('[0] must be an acfg')
  if (acfg.from !== expected.issuer) problems.push('[0] acfg is not from the issuer')
  if (Number(acfg.assetId) !== expected.assetId) problems.push('[0] acfg is not on the reserved ASA')
  if (acfg.note !== expected.noteJson) problems.push('[0] acfg note does not match the stored ARC-69 note')
  if (acfg.manager !== expected.issuer) problems.push('[0] acfg manager is not the issuer')
  if (acfg.freeze !== expected.issuer) problems.push('[0] acfg freeze is not the issuer')
  if (acfg.clawback !== expected.issuer) problems.push('[0] acfg clawback is not the issuer')
  if (acfg.reserve) problems.push('[0] acfg reserve is not empty')
  if (axfer.type !== 'axfer') problems.push('[1] must be an axfer')
  if (axfer.from !== expected.issuer) problems.push('[1] axfer is not from the issuer')
  if (Number(axfer.assetId) !== expected.assetId) problems.push('[1] axfer is not of the reserved ASA')
  if (axfer.to !== expected.student) problems.push('[1] axfer is not to the student wallet')
  if (BigInt(axfer.amount ?? -1) !== BigInt(1)) problems.push('[1] axfer amount is not 1')
  if (afrz.type !== 'afrz') problems.push('[2] must be an afrz')
  if (afrz.from !== expected.issuer) problems.push('[2] afrz is not from the issuer')
  if (Number(afrz.assetId) !== expected.assetId) problems.push('[2] afrz is not of the reserved ASA')
  if (afrz.target !== expected.student) problems.push('[2] afrz target is not the student wallet')
  if (afrz.frozen !== true) problems.push('[2] afrz is not frozen=true')
  return problems
}

export interface RecordSealedDeps {
  issuances: BadgeIssuanceRepo
  /** Optional read-only chain check. If it throws a non-AcademicError, the seal is recorded as not chain-verified. */
  readSealTx?: (txId: string) => Promise<SealGroupOnChain>
}

/**
 * Record the transaction id of the human-signed seal group. When a chain reader is provided
 * and reachable, the txId must be a confirmed group matching the stored plan; a mismatch is 409.
 * If the node is unreachable, the seal is recorded as not chain-verified, with a notice.
 */
export async function recordSealedIssuance(
  deps: RecordSealedDeps,
  id: number,
  rawTxId: unknown,
  sealedBy?: string | null
): Promise<BadgeIssuanceRecord & { notice?: string }> {
  const existing = await deps.issuances.get(id)
  const txId = validateTxId(rawTxId)
  if (existing.status === 'released') {
    throw new AcademicError(409, 'A released issuance cannot be sealed; approve the request again')
  }
  if (existing.status === 'sealed' && existing.sealTxId !== txId) {
    throw new AcademicError(409, 'This metaBADGE is already sealed; the transaction id cannot be changed')
  }
  if (existing.status === 'sealed' && existing.sealChainVerified) return existing

  let chainVerified = false
  let notice: string | undefined
  if (deps.readSealTx) {
    try {
      const info = await deps.readSealTx(txId)
      // A lagging indexer (txId not found yet) is 409, never recorded as unverified:
      // treating "not found" as unverified would let unknown txIds through.
      if (info.notFound || info.transactions.length === 0) {
        throw new AcademicError(409, SEAL_NOT_INDEXED_MESSAGE)
      }
      const problems = sealGroupProblems(info, {
        txId,
        issuer: existing.issuerAddress,
        student: existing.walletAddress,
        assetId: existing.asaId,
        noteJson: JSON.stringify(existing.note),
      })
      if (problems.length) {
        const message = `Transaction ${txId} is not the confirmed seal group for this issuance: ${problems.join('; ')}`
        if (existing.status === 'sealed') {
          // An unverified seal stays sealed. Log the later mismatch; do not change state.
          console.error('[badge-requests] later seal check does not match a recorded unverified seal; state left unchanged:', message)
          throw new AcademicError(409, message)
        }
        throw new AcademicError(409, message)
      }
      chainVerified = true
    } catch (e) {
      if (e instanceof AcademicError) throw e
      console.error('[badge-requests] seal chain check failed:', e)
      notice = 'The seal group could not be checked on chain. It was recorded as not chain-verified.'
    }
  }
  const record = await deps.issuances.recordSealed(id, txId, sealedBy, chainVerified)
  return notice ? { ...record, notice } : record
}


// ---------------------------------------------------------------------------
// Store (SQLite; same table shape for the Postgres adapter)
// ---------------------------------------------------------------------------

type Row = Omit<BadgeIssuanceRecord, 'note' | 'seal' | 'hashVerified' | 'sealChainVerified'> & {
  noteJson: string
  sealJson: string
  hashVerified: number
  sealChainVerified: number
}

function fromRow(r: Row): BadgeIssuanceRecord {
  const { noteJson, sealJson, hashVerified, sealChainVerified, ...rest } = r
  return {
    ...rest,
    hashVerified: hashVerified === 1,
    sealChainVerified: sealChainVerified === 1,
    note: JSON.parse(noteJson) as Arc69Note,
    seal: JSON.parse(sealJson) as UnsignedSealGroup,
  }
}

function now(): string {
  return new Date().toISOString()
}

export class BadgeIssuanceRepo {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  async list(campusId: number): Promise<BadgeIssuanceRecord[]> {
    const rows = await this.db.all<Row>(
      'SELECT * FROM badge_issuances WHERE campusId = ? ORDER BY approvedAt DESC, id DESC',
      [campusId]
    )
    return rows.map(fromRow)
  }

  async get(id: number): Promise<BadgeIssuanceRecord> {
    const row = await this.db.get<Row>('SELECT * FROM badge_issuances WHERE id = ?', [id])
    if (!row) throw new AcademicError(404, 'Badge issuance not found')
    return fromRow(row)
  }

  /** The active (non-released) issuance for this request on this campus, if any. */
  async findByRequest(campusId: number, requestHash: string): Promise<BadgeIssuanceRecord | null> {
    const row = await this.db.get<Row>(
      `SELECT * FROM badge_issuances WHERE campusId = ? AND requestHash = ? AND status != 'released' ORDER BY id DESC`,
      [campusId, requestHash]
    )
    return row ? fromRow(row) : null
  }

  /**
   * Approve a request: in ONE transaction, reserve one available blank mC Token for this
   * campus and issuer, build the seal group for it, and store the issuance (`seal_queued`).
   * One active issuance per request per campus (released rows do not block a new approval).
   * 409 if the pool has no blank mC Token left.
   *
   * SQLite: the whole transaction holds the database write lock (BEGIN IMMEDIATE). Postgres:
   * the transaction first takes pg_advisory_xact_lock keyed on (campus, request hash), so
   * concurrent approvals of the SAME request run one at a time, and only then re-checks for an
   * existing issuance. Only after that is a token claimed with SELECT ... FOR UPDATE SKIP LOCKED
   * (so approvals of different requests never get the same blank mC Token; the conditional
   * UPDATE below re-checks status = 'available'). A loser therefore never touches the pool.
   * As a backstop, a unique violation (23505) or a token miss is turned into the "Already
   * approved" 409 with the winner's issuanceId and status, re-read AFTER the failed Postgres
   * transaction has rolled back (a statement in an aborted transaction cannot run).
   */
  async approve(input: {
    campusId: number
    requestHash: string
    studentRowId: number
    courseId: number
    sessionAsa: number
    walletAddress: string
    issuerAddress: string
    term: string
    hashVerified: boolean
    note: Arc69Note
    noteJson: string
    network: string
    approvedBy?: string | null
  }): Promise<BadgeIssuanceRecord> {
    assertNotMainnet(input.network)
    let issuanceId: number
    try {
      issuanceId = await this.approveInTransaction(input)
    } catch (e) {
      // Backstop: the transaction has rolled back. If the request now has an active issuance (a
      // concurrent approve won), answer with the plain "Already approved" 409 and its details.
      if (e instanceof AcademicError && e.status === 409 && (e as ApproveRaceError).raceCheck) {
        const winner = await this.findByRequest(input.campusId, input.requestHash)
        if (winner) throw alreadyApprovedError(winner)
        if (e.message === ALREADY_APPROVED_PLACEHOLDER) {
          throw new AcademicError(409, alreadyApprovedMessage('seal_queued'))
        }
      }
      throw e
    }
    return this.get(issuanceId)
  }

  private async approveInTransaction(input: {
    campusId: number
    requestHash: string
    studentRowId: number
    courseId: number
    sessionAsa: number
    walletAddress: string
    issuerAddress: string
    term: string
    hashVerified: boolean
    note: Arc69Note
    noteJson: string
    network: string
    approvedBy?: string | null
  }): Promise<number> {
    const postgres = this.db.dialect === 'postgres'
    const lockClause = postgres ? ' FOR UPDATE SKIP LOCKED' : ''
    return this.db.transaction(async (): Promise<number> => {
      if (postgres) {
        // Serialize per (campus, request) BEFORE claiming a token. Released on commit/rollback.
        await this.db.get('SELECT pg_advisory_xact_lock(?::int, hashtext(?)) AS locked', [input.campusId, input.requestHash])
      }
      const active = await this.findByRequest(input.campusId, input.requestHash)
      if (active) throw alreadyApprovedError(active)
      // Prefer chain-verified blank mC Tokens, then the oldest.
      const token = await this.db.get<{ id: number; asaId: number }>(
        `SELECT id, asaId FROM blank_mc_tokens
         WHERE campusId = ? AND issuerAddress = ? AND status = 'available'
         ORDER BY chainVerified DESC, id ASC LIMIT 1${lockClause}`,
        [input.campusId, input.issuerAddress]
      )
      if (!token) throw raceCheckError(new AcademicError(409, 'No blank mC Token available; mint more first'))
      const seal = buildUnsignedSealGroup({
        issuer: input.issuerAddress,
        student: input.walletAddress,
        assetId: token.asaId,
        noteJson: input.noteJson,
        network: input.network,
      })
      let newId: number
      try {
        newId = await this.db.insert(
          `INSERT INTO badge_issuances
            (campusId, requestHash, studentRowId, courseId, sessionAsa, walletAddress, issuerAddress, term, hashVerified,
             status, noteJson, asaId, sealJson, network, approvedAt, approvedBy)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'seal_queued', ?, ?, ?, ?, ?, ?)`,
          [
            input.campusId,
            input.requestHash,
            input.studentRowId,
            input.courseId,
            input.sessionAsa,
            input.walletAddress,
            input.issuerAddress,
            input.term,
            input.hashVerified ? 1 : 0,
            JSON.stringify(input.note),
            token.asaId,
            JSON.stringify(seal),
            input.network,
            now(),
            input.approvedBy ?? null,
          ]
        )
      } catch (e) {
        if (isUniqueViolation(e)) throw raceCheckError(new AcademicError(409, ALREADY_APPROVED_PLACEHOLDER))
        throw e
      }
      const upd = await this.db.run(
        `UPDATE blank_mc_tokens SET status = 'reserved', issuanceId = ? WHERE id = ? AND status = 'available'`,
        [newId, token.id]
      )
      if (upd.changes !== 1) throw raceCheckError(new AcademicError(409, 'No blank mC Token available; mint more first'))
      return newId
    })
  }

  /** Record the transaction id of the human-signed seal group. The reserved blank mC Token becomes a metaBADGE. */
  async recordSealed(
    id: number,
    rawTxId: unknown,
    sealedBy?: string | null,
    chainVerified = false
  ): Promise<BadgeIssuanceRecord> {
    const existing = await this.get(id)
    const txId = validateTxId(rawTxId)
    if (existing.status === 'released') {
      throw new AcademicError(409, 'A released issuance cannot be sealed; approve the request again')
    }
    if (existing.status === 'sealed') {
      if (existing.sealTxId !== txId) {
        throw new AcademicError(409, 'This metaBADGE is already sealed; the transaction id cannot be changed')
      }
      if (chainVerified && !existing.sealChainVerified) {
        await this.db.run(`UPDATE badge_issuances SET sealChainVerified = 1 WHERE id = ? AND status = 'sealed'`, [id])
        return this.get(id)
      }
      return existing
    }
    await this.db.transaction(async () => {
      const upd = await this.db.run(
        `UPDATE badge_issuances SET status = 'sealed', sealTxId = ?, sealedAt = ?, sealedBy = ?, sealChainVerified = ?
         WHERE id = ? AND status = 'seal_queued'`,
        [txId, now(), sealedBy ?? null, chainVerified ? 1 : 0, id]
      )
      if (upd.changes !== 1) throw new AcademicError(409, 'This issuance is not waiting for a seal')
      await this.db.run(`UPDATE blank_mc_tokens SET status = 'sealed' WHERE issuanceId = ? AND status = 'reserved'`, [id])
    })
    return this.get(id)
  }

  /**
   * Release a `seal_queued` issuance: return its reserved blank mC Token to the pool as available
   * and mark this row `released`. Never deletes. A sealed issuance returns 409. The same request
   * can then be approved again.
   */
  async release(id: number, releasedBy?: string | null): Promise<BadgeIssuanceRecord> {
    const existing = await this.get(id)
    if (existing.status === 'sealed') {
      throw new AcademicError(409, 'A sealed metaBADGE cannot be released')
    }
    if (existing.status === 'released') {
      throw new AcademicError(409, 'This issuance is already released')
    }
    await this.db.transaction(async () => {
      const upd = await this.db.run(
        `UPDATE badge_issuances SET status = 'released', releasedAt = ?, releasedBy = ?
         WHERE id = ? AND status = 'seal_queued'`,
        [now(), releasedBy ?? null, id]
      )
      if (upd.changes !== 1) throw new AcademicError(409, 'This issuance is not waiting for a seal')
      const tok = await this.db.run(
        `UPDATE blank_mc_tokens SET status = 'available', issuanceId = NULL WHERE issuanceId = ? AND status = 'reserved'`,
        [id]
      )
      if (tok.changes !== 1) {
        throw new AcademicError(409, 'The reserved blank mC Token could not be returned to the pool')
      }
    })
    return this.get(id)
  }
}
