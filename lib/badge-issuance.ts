/**
 * Badge issuance: approve an off-chain badge request and queue the unsigned seal group that
 * sends one mC Token to the student as a metaBADGE.
 *
 * Nothing here signs or sends. The Badge Manager builds and stores the transactions; a human
 * signs them with the Treasury (issuer) wallet. The app never holds issuer or Treasury keys.
 *
 * A metaBADGE is 1 unit of the existing TestNet mC Token ASA (MC_TOKEN_ASA_ID, 773957514),
 * sent from the campus Treasury. Nothing new is minted, and there is no acfg: ARC-69 metadata on
 * the ASA would be shared by every unit, so the seal lives in the transfer's note instead.
 *
 * Flow (no delete, no unfreeze):
 *   1. The campus records a badge request off-chain (lib/badge-requests.ts) after it has
 *      verified the student's identity and that the requesting wallet is theirs.
 *   2. Approving the request checks that the student wallet has opted in to mC Token and that
 *      the Treasury holds at least 1 unit, then stores the unsigned seal group, status
 *      `seal_queued`:
 *        [0] axfer 1 mC Token Treasury -> student, note = the institutional seal JSON
 *            (ARC-69 shape: student hash, course, session_asa, SLOs, request id, term,
 *            institution; at most 1024 bytes)
 *        [1] afrz  freeze the student's mC Token holding (frozen = true)
 *      One atomic group with one group id, both sent by the Treasury.
 *      A student whose holding is already frozen (a later metaBADGE) cannot receive a plain
 *      transfer, so [0] is then a clawback-authority transfer: sent by the Treasury as the
 *      clawback account with assetSender = Treasury. See docs/second-badge-transfer.md.
 *   3. After a human signs and sends it, POST .../sealed records the txId: status `sealed`.
 *      When the indexer is reachable, the txId must be a confirmed group matching the plan.
 *   4. POST .../release (admin-only, never deletes): a `seal_queued` issuance that was never
 *      sealed is marked `released`; the request can then be approved again. A sealed
 *      metaBADGE cannot be released.
 *
 * TestNet only (see issuance-network.ts). The Treasury keeps manager, freeze and clawback on
 * mC Token; clawback is used only as the transfer mechanism for later metaBADGES. Account
 * recovery is pending next release.
 *
 * Terminology: a course is taught as one or more sessions per term. The per-session SLO text
 * ASA is the session ASA (`session_asa` in the note).
 */
import algosdk from 'algosdk'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AcademicError } from './academic-structure'
import { assertNotMainnet, assertNotMainnetParams } from './issuance-network'
import { isUniqueViolation, toSqlDb, type SqlDb } from './storage/sql-db'

export const BADGE_NOTE_SCHEMA = 'metabadge/1' as const
/** The seal note must fit in the 1 KB note field. */
export const MAX_BADGE_NOTE_BYTES = 1024
export const REQUEST_HASH_RE = /^[0-9a-f]{48}$/
const TERM_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,31}$/
const TX_ID_RE = /^[A-Z2-7]{52}$/
export const SEAL_NOT_INDEXED_MESSAGE = 'The seal transaction is not indexed yet, retry shortly'

/** The existing TestNet mC Token ASA. A metaBADGE is 1 unit of it, sent from the Treasury. */
export const MC_TOKEN_ASA_ID = 773957514

/**
 * How [0] moves the unit:
 *   'axfer'    a plain transfer from the Treasury (the student's holding is not frozen yet);
 *   'clawback' a clawback-authority transfer (sender = Treasury as clawback, assetSender =
 *              Treasury), which still delivers when the student's holding is frozen.
 */
export type TransferPath = 'axfer' | 'clawback'

/** Shown when a stored seal group predates this format (it cannot be rebuilt or verified). */
export const LEGACY_SEAL_MESSAGE =
  'This issuance was queued with an earlier seal group format and cannot be signed now. Release it, then approve the request again.'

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
      type: 'axfer'
      path: TransferPath
      from: string
      /** Set only on the clawback path: the account the unit is taken from (the Treasury). */
      assetSender: string | null
      to: string
      assetId: number
      amount: 1
      noteJson: string
      noteBytes: number
    }
  | { index: 1; type: 'afrz'; from: string; target: string; assetId: number; frozen: true }

export interface UnsignedSealGroup {
  atomic: true
  network: string
  signed: false
  transferPath: TransferPath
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
  /** The mC Token ASA id (MC_TOKEN_ASA_ID); one unit of it is the metaBADGE once sealed. */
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
 * waiting for its seal group to be signed (record the seal, or release the issuance first).
 * Released issuances do not block a new approval.
 */
export function alreadyApprovedMessage(status: IssuanceStatus | null | undefined): string {
  if (status === 'sealed') {
    return 'Already approved and sealed: the metaBADGE for this badge request is sealed on this campus, so it cannot be approved again.'
  }
  return 'Already approved: this badge request is waiting for its seal group to be signed. Record the seal, or release it before approving again.'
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

/** ARC-69 `description` is at most 200 UTF-16 code units. */
export const MAX_ARC69_DESCRIPTION_UTF16_UNITS = 200

/**
 * Cut an ARC-69 description to at most 200 UTF-16 code units, like `String.prototype.slice(0, 200)`,
 * except that a surrogate pair straddling the cut is dropped whole, so the result never ends in a
 * lone high surrogate (for example half of an emoji). Same rule as `Arc69Note.truncateDescription`
 * in the mC Badge Manager iOS app. The cut is by UTF-16 units, not by grapheme clusters: a
 * combining mark (for example U+0301 after "e") can be separated from its base. No ellipsis.
 */
export function truncateArc69Description(raw: string): string {
  if (raw.length <= MAX_ARC69_DESCRIPTION_UTF16_UNITS) return raw
  let end = MAX_ARC69_DESCRIPTION_UTF16_UNITS
  const last = raw.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return raw.slice(0, end)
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
    description: truncateArc69Description(`metaBADGE: ${input.courseCode} ${input.courseName}`),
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

/** True when a stored seal group uses the current [axfer with note, afrz] format. */
export function isCurrentSealGroup(group: UnsignedSealGroup | null | undefined): boolean {
  const [send, freeze] = group?.steps ?? []
  return group?.steps?.length === 2 && send?.type === 'axfer' && freeze?.type === 'afrz'
}

const SEAL_INSTRUCTION_TAIL =
  'After it confirms, record the transaction id. Interim TestNet only: the Treasury keeps manager, freeze and clawback.'

/**
 * The unsigned seal group for one approved request. Order matters: [0] axfer of 1 mC Token to
 * the student carrying the seal note, then [1] afrz freezing the student's holding. On the
 * 'clawback' path [0] is a clawback-authority transfer (assetSender = Treasury), which still
 * delivers to an already-frozen holding. Refuses on MainNet.
 */
export function buildUnsignedSealGroup(opts: {
  issuer: string
  student: string
  assetId: number
  noteJson: string
  network: string
  path?: TransferPath
}): UnsignedSealGroup {
  assertNotMainnet(opts.network)
  const path: TransferPath = opts.path ?? 'axfer'
  const first =
    path === 'clawback'
      ? 'The student already holds a frozen mC Token, so the transfer is sent by the Treasury as the clawback account (asset sender = Treasury), which can deliver to a frozen holding.'
      : 'The student must already be opted in to mC Token.'
  return {
    atomic: true,
    network: opts.network,
    signed: false,
    transferPath: path,
    steps: [
      {
        index: 0,
        type: 'axfer',
        path,
        from: opts.issuer,
        assetSender: path === 'clawback' ? opts.issuer : null,
        to: opts.student,
        assetId: opts.assetId,
        amount: 1,
        noteJson: opts.noteJson,
        noteBytes: Buffer.byteLength(opts.noteJson, 'utf8'),
      },
      { index: 1, type: 'afrz', from: opts.issuer, target: opts.student, assetId: opts.assetId, frozen: true },
    ],
    instruction: `${first} A human signs both with the Treasury wallet as one atomic group, in this order: transfer 1 mC Token to the student with the seal note, then freeze the student holding. ${SEAL_INSTRUCTION_TAIL}`,
  }
}

/** Real algosdk transactions for the seal group (unsigned, one group id). For wallets and simulation. */
export function sealTxns(group: UnsignedSealGroup, params: algosdk.SuggestedParams): algosdk.Transaction[] {
  assertNotMainnet(group.network)
  assertNotMainnetParams(params)
  if (!isCurrentSealGroup(group)) throw new AcademicError(409, LEGACY_SEAL_MESSAGE)
  const [send, freeze] = group.steps
  if (send.type !== 'axfer' || freeze.type !== 'afrz') throw new AcademicError(500, 'Seal group is out of order')
  const txns = [
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: send.from,
      receiver: send.to,
      amount: 1,
      assetIndex: send.assetId,
      // Clawback path only: the Treasury (clawback account) moves the unit out of its own holding.
      ...(send.path === 'clawback' && send.assetSender ? { assetSender: send.assetSender } : {}),
      note: new TextEncoder().encode(send.noteJson),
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
  /** Clawback transfers only: the account the unit was taken from. */
  assetSender?: string | null
  amount?: number | bigint
  target?: string | null
  frozen?: boolean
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
  expected: { txId: string; issuer: string; student: string; assetId: number; noteJson: string; path: TransferPath }
): string[] {
  const problems: string[] = []
  if (!info.confirmed) problems.push('the transaction is not confirmed')
  if (info.transactions.length !== 2) {
    problems.push('the group must contain exactly 2 transactions')
    return problems
  }
  const [axfer, afrz] = info.transactions
  if (axfer.type !== 'axfer') problems.push('[0] must be an axfer')
  if (axfer.from !== expected.issuer) problems.push('[0] axfer is not from the issuer')
  if (Number(axfer.assetId) !== expected.assetId) problems.push('[0] axfer is not of mC Token')
  if (axfer.to !== expected.student) problems.push('[0] axfer is not to the student wallet')
  if (BigInt(axfer.amount ?? -1) !== BigInt(1)) problems.push('[0] axfer amount is not 1')
  if (axfer.note !== expected.noteJson) problems.push('[0] axfer note does not match the stored seal note')
  if (expected.path === 'clawback') {
    if (axfer.assetSender !== expected.issuer) problems.push('[0] clawback transfer does not take the unit from the issuer')
  } else if (axfer.assetSender) {
    problems.push('[0] axfer must not be a clawback transfer')
  }
  if (afrz.type !== 'afrz') problems.push('[1] must be an afrz')
  if (afrz.from !== expected.issuer) problems.push('[1] afrz is not from the issuer')
  if (Number(afrz.assetId) !== expected.assetId) problems.push('[1] afrz is not of mC Token')
  if (afrz.target !== expected.student) problems.push('[1] afrz target is not the student wallet')
  if (afrz.frozen !== true) problems.push('[1] afrz is not frozen=true')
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
  if (existing.status === 'seal_queued' && !isCurrentSealGroup(existing.seal)) {
    throw new AcademicError(409, LEGACY_SEAL_MESSAGE)
  }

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
        path: existing.seal.transferPath ?? 'axfer',
      })
      if (problems.length) {
        const message = `Transaction ${txId} is not the confirmed seal group for this issuance: ${problems.join('; ')}`
        if (existing.status === 'sealed') {
          // An unverified seal stays sealed. Log the later mismatch; do not change state.
          console.error('[badge-requests] later seal check does not match a recorded unverified seal; state left unchanged:', message)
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

export interface ApproveIssuanceInput {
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
  /** mC Token ASA id; defaults to MC_TOKEN_ASA_ID. */
  assetId?: number
  /** True when the chain shows the student's (or the Treasury's) mC Token holding is frozen. */
  holdingFrozen?: boolean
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
   * Approve a request: in ONE transaction, claim the off-chain badge request, pick the transfer
   * path, build the seal group and store the issuance (`seal_queued`). One active issuance per
   * request per campus (released rows do not block a new approval).
   *
   * Transfer path: 'clawback' when the chain shows a frozen holding (holdingFrozen) OR this
   * wallet already has another active (seal_queued or sealed) issuance of the same ASA, since
   * that one leaves the holding frozen once it is signed. Otherwise a plain 'axfer'.
   *
   * SQLite: the whole transaction holds the database write lock (BEGIN IMMEDIATE). Postgres:
   * the transaction first takes pg_advisory_xact_lock keyed on (campus, request hash), so
   * concurrent approvals of the SAME request run one at a time, then a second advisory lock on
   * the student wallet, so two different requests for the same student pick their transfer
   * paths one at a time. Only then does it re-check for an existing issuance and claim the
   * request row with a conditional UPDATE (issuanceId IS NULL). As a backstop, a unique
   * violation (23505) or a lost claim is turned into the "Already approved" 409 with the
   * winner's issuanceId and status, re-read AFTER the failed Postgres transaction has rolled
   * back (a statement in an aborted transaction cannot run).
   */
  async approve(input: ApproveIssuanceInput): Promise<BadgeIssuanceRecord> {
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

  private async approveInTransaction(input: ApproveIssuanceInput): Promise<number> {
    const postgres = this.db.dialect === 'postgres'
    const assetId = input.assetId ?? MC_TOKEN_ASA_ID
    return this.db.transaction(async (): Promise<number> => {
      if (postgres) {
        // Serialize per (campus, request), then per student wallet. Released on commit/rollback.
        await this.db.get('SELECT pg_advisory_xact_lock(?::int, hashtext(?)) AS locked', [input.campusId, input.requestHash])
        await this.db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`mc-wallet:${input.walletAddress}`])
      }
      const active = await this.findByRequest(input.campusId, input.requestHash)
      if (active) throw alreadyApprovedError(active)
      const request = await this.db.get<{ id: number; issuanceId: number | null }>(
        'SELECT id, issuanceId FROM badge_requests WHERE campusId = ? AND requestHash = ?',
        [input.campusId, input.requestHash]
      )
      if (!request) throw new AcademicError(404, 'No badge request with that hash on this campus')
      const other = await this.db.get<{ id: number }>(
        `SELECT id FROM badge_issuances WHERE walletAddress = ? AND asaId = ? AND status != 'released' LIMIT 1`,
        [input.walletAddress, assetId]
      )
      const path: TransferPath = input.holdingFrozen || other ? 'clawback' : 'axfer'
      const seal = buildUnsignedSealGroup({
        issuer: input.issuerAddress,
        student: input.walletAddress,
        assetId,
        noteJson: input.noteJson,
        network: input.network,
        path,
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
            assetId,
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
      // Claim the request row: only one active issuance may point at it.
      const claim = await this.db.run(
        `UPDATE badge_requests SET issuanceId = ? WHERE id = ? AND issuanceId IS NULL`,
        [newId, request.id]
      )
      if (claim.changes !== 1) throw raceCheckError(new AcademicError(409, ALREADY_APPROVED_PLACEHOLDER))
      return newId
    })
  }

  /** Record the transaction id of the human-signed seal group. The sent mC Token unit is then a metaBADGE. */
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
    // The seal and closing the request commit together on both backends.
    await this.db.transaction(async () => {
      const upd = await this.db.run(
        `UPDATE badge_issuances SET status = 'sealed', sealTxId = ?, sealedAt = ?, sealedBy = ?, sealChainVerified = ?
         WHERE id = ? AND status = 'seal_queued'`,
        [txId, now(), sealedBy ?? null, chainVerified ? 1 : 0, id]
      )
      if (upd.changes !== 1) throw new AcademicError(409, 'This issuance is not waiting for a seal')
      // A sealed metaBADGE closes its request: the student may file a new request for a later badge.
      await this.db.run(
        `UPDATE badge_requests SET "isOpen" = 0 WHERE campusId = ? AND requestHash = ?`,
        [existing.campusId, existing.requestHash]
      )
    })
    return this.get(id)
  }

  /**
   * Release a `seal_queued` issuance: mark it `released` and free its badge request so it can be
   * approved again. Never deletes. A sealed metaBADGE cannot be released (409).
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
      await this.db.run(`UPDATE badge_requests SET issuanceId = NULL, "isOpen" = 1 WHERE issuanceId = ?`, [id])
    })
    return this.get(id)
  }
}
