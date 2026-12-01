/**
 * Blank mC Token pool.
 *
 * The Treasury (the issuer wallet) pre-mints BLANK 1-of-1 mC Tokens (acfg create, total 1,
 * decimals 0, NO note) and holds them. A blank mC Token carries no metadata. It becomes a
 * metaBADGE only when an approved badge request seals it (see badge-issuance.ts).
 *
 * Nothing here signs or sends. A human signs the mints with the issuer wallet and then
 * records each new ASA id here. Pool rows are never deleted.
 *
 * Statuses: available -> reserved (an approval queued the seal) -> sealed (seal recorded),
 * or reserved -> available when a `seal_queued` issuance is released (the issuance row is kept).
 *
 * Interim TestNet-only keys: see issuance-network.ts (manager, freeze and clawback = Treasury).
 */
import algosdk from 'algosdk'
import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AcademicError, parseId } from './academic-structure'
import { assertNotMainnet, assertNotMainnetParams, confirmNotMainnetParams, type GenesisParams } from './issuance-network'
import { isUniqueViolation, toSqlDb, type SqlDb } from './storage/sql-db'

/** TestNet names for blank mC Tokens (unit mCT, asset name "mC Token"). The final names get confirmed with George before MainNet. */
export const BLANK_MC_TOKEN_UNIT_NAME = 'mCT' as const
export const BLANK_MC_TOKEN_ASSET_NAME = 'mC Token' as const
export const MAX_BLANK_MINT_PLAN = 20

export type BlankMcTokenStatus = 'available' | 'reserved' | 'sealed'

export interface BlankMcTokenRecord {
  id: number
  campusId: number
  asaId: number
  issuerAddress: string
  status: BlankMcTokenStatus
  issuanceId: number | null
  chainVerified: boolean
  network: string
  recordedAt: string
  recordedBy: string | null
}

/** One unsigned blank mC Token mint: acfg create, total 1, decimals 0, no note. */
export interface UnsignedBlankMint {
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
  clawback: string
  note: null
  network: string
  signed: false
}

export function buildUnsignedBlankMint(opts: { issuer: string; network: string }): UnsignedBlankMint {
  assertNotMainnet(opts.network)
  return {
    type: 'acfg',
    action: 'create',
    from: opts.issuer,
    total: 1,
    decimals: 0,
    defaultFrozen: false,
    unitName: BLANK_MC_TOKEN_UNIT_NAME,
    assetName: BLANK_MC_TOKEN_ASSET_NAME,
    // Interim, TestNet only (see issuance-network.ts). Same three roles at mint and at seal.
    manager: opts.issuer,
    freeze: opts.issuer,
    // TODO(George): lost-wallet reissue = clawback restricted to the same student's new wallet.
    clawback: opts.issuer,
    reserve: '',
    note: null,
    network: opts.network,
    signed: false,
  }
}

/** Real algosdk create transaction (unsigned). No note. A random lease keeps identical mints distinct. */
export function blankMintTxn(mint: UnsignedBlankMint, params: algosdk.SuggestedParams): algosdk.Transaction {
  assertNotMainnet(mint.network)
  assertNotMainnetParams(params)
  if (mint.defaultFrozen) throw new AcademicError(409, 'A blank mC Token must not be default-frozen')
  if (mint.reserve) throw new AcademicError(409, 'A blank mC Token reserve must be empty')
  return algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: mint.from,
    total: 1,
    decimals: 0,
    defaultFrozen: false,
    unitName: mint.unitName,
    assetName: mint.assetName,
    manager: mint.manager,
    freeze: mint.freeze,
    clawback: mint.clawback,
    reserve: undefined,
    lease: randomBytes(32),
    suggestedParams: params,
  })
}

/** What the optional on-chain check reads about a recorded ASA (injected; no network in unit tests). */
export interface ChainAssetInfo {
  creator: string
  total: number | bigint
  decimals: number
  defaultFrozen: boolean
  manager: string | null
  freeze: string | null
  clawback: string | null
  reserve: string | null
  treasuryHolding: number | bigint
  /** True if any acfg for this asset (including the create) already carries a note. */
  hasNote: boolean
}

/** Returns the reasons a recorded ASA is not a clean blank mC Token (empty list = OK). */
export function blankMcTokenProblems(info: ChainAssetInfo, issuer: string): string[] {
  const problems: string[] = []
  if (info.creator !== issuer) problems.push('creator is not the issuer (Treasury)')
  if (BigInt(info.total) !== BigInt(1) || info.decimals !== 0) problems.push('must be total 1 with decimals 0')
  if (info.manager !== issuer) problems.push('manager is not the issuer')
  if (info.freeze !== issuer) problems.push('freeze is not the issuer')
  if (info.clawback !== issuer) problems.push('clawback is not the issuer')
  if (info.defaultFrozen) problems.push('must not be default-frozen')
  if (info.reserve) problems.push('reserve must be empty')
  if (BigInt(info.treasuryHolding) !== BigInt(1)) problems.push('the Treasury does not hold it')
  if (info.hasNote) problems.push('it already carries a note (not blank)')
  return problems
}

export interface BlankMcTokenDeps {
  catalog: { getCampus(id: number): Promise<{ id: number; code: string; archivedAt?: string | null }> }
  pool: BlankMcTokenRepo
  issuerForCampus: (campus: { id: number; code: string }) => string | null
  network: string
  /** algod params (genesis id/hash). Recording a blank mC Token refuses MainNet (409) and fails closed (503) if unreachable. */
  fetchParams: () => Promise<GenesisParams>
  /** Optional read-only chain check. If it throws, the token is recorded as not chain-verified. */
  readAsset?: (asaId: number, issuer: string) => Promise<ChainAssetInfo>
}

function requireObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AcademicError(400, 'Request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

async function issuerOrThrow(deps: BlankMcTokenDeps, campusId: number): Promise<string> {
  const campus = await deps.catalog.getCampus(campusId)
  if (campus.archivedAt) throw new AcademicError(409, 'Cannot mint blank mC Tokens for an archived campus')
  const issuer = deps.issuerForCampus(campus)
  if (!issuer) {
    throw new AcademicError(
      409,
      'Issuer (Treasury) address is not configured. Set CAMPUS_TREASURY_ADDRESSES or NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS.'
    )
  }
  return issuer
}

/** POST /api/treasury/blank-mc-tokens/mint-plan {campusId, count}: N unsigned blank mints. Stores nothing. */
export async function planBlankMints(deps: BlankMcTokenDeps, body: unknown) {
  const o = requireObject(body)
  const extra = Object.keys(o).filter((k) => k !== 'campusId' && k !== 'count')
  if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
  assertNotMainnet(deps.network)
  const campusId = parseId(o.campusId, 'campusId')
  // count must be a JSON integer (the string "3" is refused).
  if (typeof o.count !== 'number' || !Number.isSafeInteger(o.count) || o.count <= 0 || o.count > MAX_BLANK_MINT_PLAN) {
    throw new AcademicError(400, `count must be a JSON integer from 1 to ${MAX_BLANK_MINT_PLAN}`)
  }
  const count = o.count
  const issuer = await issuerOrThrow(deps, campusId)
  const mints = Array.from({ length: count }, () => buildUnsignedBlankMint({ issuer, network: deps.network }))
  return {
    campusId,
    issuer,
    network: deps.network,
    count,
    mints,
    instruction:
      'A human signs each create with the issuer (Treasury) wallet. Each needs 0.1 ALGO of Treasury minimum balance. Then record each new ASA id. Nothing is stored until you do.',
  }
}

/** POST /api/treasury/blank-mc-tokens {campusId, asaId}: record a minted blank mC Token in the pool. */
export async function recordBlankMcToken(deps: BlankMcTokenDeps, body: unknown, recordedBy: string | null) {
  const o = requireObject(body)
  const extra = Object.keys(o).filter((k) => k !== 'campusId' && k !== 'asaId')
  if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
  assertNotMainnet(deps.network)
  const campusId = parseId(o.campusId, 'campusId')
  const asaId = parseId(o.asaId, 'asaId')
  const issuer = await issuerOrThrow(deps, campusId)
  if (await deps.pool.findByAsa(asaId)) throw new AcademicError(409, 'That ASA id is already in the blank mC Token pool')
  // MainNet genesis guard before any chain check or write: nothing is recorded on refusal.
  await confirmNotMainnetParams(deps.fetchParams)

  let chainVerified = false
  let notice: string | undefined
  if (deps.readAsset) {
    try {
      const info = await deps.readAsset(asaId, issuer)
      const problems = blankMcTokenProblems(info, issuer)
      if (problems.length) {
        throw new AcademicError(409, `ASA ${asaId} is not a clean blank mC Token: ${problems.join('; ')}`)
      }
      chainVerified = true
    } catch (e) {
      if (e instanceof AcademicError) throw e
      console.error('[blank-mc-tokens] chain check failed:', e)
      notice = 'The ASA could not be checked on chain. It was recorded as not chain-verified.'
    }
  }
  const record = await deps.pool.record({ campusId, asaId, issuerAddress: issuer, chainVerified, network: deps.network, recordedBy })
  return { ...record, ...(notice ? { notice } : {}) }
}

export function poolSummary(tokens: BlankMcTokenRecord[]) {
  const count = (s: BlankMcTokenStatus) => tokens.filter((t) => t.status === s).length
  return { available: count('available'), reserved: count('reserved'), sealed: count('sealed'), total: tokens.length }
}

type Row = Omit<BlankMcTokenRecord, 'chainVerified'> & { chainVerified: number }
const fromRow = (r: Row): BlankMcTokenRecord => ({ ...r, chainVerified: r.chainVerified === 1 })

export class BlankMcTokenRepo {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  async list(campusId: number): Promise<BlankMcTokenRecord[]> {
    const rows = await this.db.all<Row>('SELECT * FROM blank_mc_tokens WHERE campusId = ? ORDER BY id', [campusId])
    return rows.map(fromRow)
  }

  async findByAsa(asaId: number): Promise<BlankMcTokenRecord | null> {
    const row = await this.db.get<Row>('SELECT * FROM blank_mc_tokens WHERE asaId = ?', [asaId])
    return row ? fromRow(row) : null
  }

  async record(input: {
    campusId: number
    asaId: number
    issuerAddress: string
    chainVerified: boolean
    network: string
    recordedBy?: string | null
  }): Promise<BlankMcTokenRecord> {
    try {
      await this.db.run(
        `INSERT INTO blank_mc_tokens (campusId, asaId, issuerAddress, status, chainVerified, network, recordedAt, recordedBy)
         VALUES (?, ?, ?, 'available', ?, ?, ?, ?)`,
        [
          input.campusId,
          input.asaId,
          input.issuerAddress,
          input.chainVerified ? 1 : 0,
          input.network,
          new Date().toISOString(),
          input.recordedBy ?? null,
        ]
      )
    } catch (e) {
      // SQLite UNIQUE or Postgres 23505 on ux_blank_mc_tokens_asa.
      if (isUniqueViolation(e)) {
        throw new AcademicError(409, 'That ASA id is already in the blank mC Token pool')
      }
      throw e
    }
    return (await this.findByAsa(input.asaId)) as BlankMcTokenRecord
  }
}
