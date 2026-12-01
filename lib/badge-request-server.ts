/** Server wiring for the badge-request routes (real stores, chain reader and algod params). */
import algosdk from 'algosdk'
import { getBadgeAppId } from './app-ids'
import { chainEndpoints, readChainBadgeRequests } from './badge-chain-reader'
import type { BadgeRequestDeps } from './badge-request-api'
import { AcademicError } from './academic-structure'
import { getConfiguredNetwork } from './algorand-network'
import { isStudentIdVerifyEnabled } from './student-id-verify'
import { treasuryAddressForCampus } from './treasury'
import { getBadgeIssuanceStore, getBlankMcTokenStore, getCatalogStore, getStudentStore } from './storage'
import { type BadgeIssuanceRecord, encodeUnsigned, sealTxns } from './badge-issuance'
import { blankMintTxn, type BlankMcTokenDeps, type ChainAssetInfo, type UnsignedBlankMint } from './blank-mc-tokens'

export function badgeRequestDeps(): BadgeRequestDeps {
  return {
    catalog: getCatalogStore(),
    students: getStudentStore(),
    issuances: getBadgeIssuanceStore(),
    readChain: () => readChainBadgeRequests(getBadgeAppId()),
    // The Treasury is the issuer wallet this sprint.
    issuerForCampus: treasuryAddressForCampus,
    studentIdVerify: isStudentIdVerifyEnabled(),
    network: getConfiguredNetwork() || 'testnet',
  }
}

export function blankMcTokenDeps(): BlankMcTokenDeps {
  return {
    catalog: getCatalogStore(),
    pool: getBlankMcTokenStore(),
    issuerForCampus: treasuryAddressForCampus,
    network: getConfiguredNetwork() || 'testnet',
    readAsset: chainAssetReader,
  }
}

const VALID_ROUNDS = 1000

export async function suggestedParams(): Promise<algosdk.SuggestedParams> {
  const { algod } = chainEndpoints()
  const headers: Record<string, string> = {}
  if (algod.token) headers[algod.tokenHeader] = algod.token
  const res = await fetch(`${algod.base}/v2/transactions/params`, { headers, signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error(`algod params HTTP ${res.status}`)
  const p = (await res.json()) as { 'last-round': number; 'min-fee': number; 'genesis-id': string; 'genesis-hash': string }
  return {
    flatFee: true,
    fee: BigInt(p['min-fee']),
    minFee: BigInt(p['min-fee']),
    firstValid: BigInt(p['last-round']),
    lastValid: BigInt(p['last-round'] + VALID_ROUNDS),
    genesisID: p['genesis-id'],
    genesisHash: Buffer.from(p['genesis-hash'], 'base64'),
  }
}

const NODE_UNAVAILABLE =
  'Node unavailable: unsigned transactions were not built. The stored plan is unchanged; try again.'

/**
 * Add base64 unsigned transactions (msgpack) for wallets, valid for ~1000 rounds: the seal group
 * in order [acfg seal, axfer, afrz]. If algod is unreachable, return the record without them and
 * a generic notice; the raw error goes to the server log only. Refuses on MainNet.
 */
export async function withUnsignedTxns(record: BadgeIssuanceRecord) {
  try {
    if (record.status === 'sealed') return record
    const params = await suggestedParams()
    return { ...record, unsignedTxns: encodeUnsigned(sealTxns(record.seal, params)) }
  } catch (error) {
    if (error instanceof AcademicError) throw error
    console.error('[badge-requests] could not build unsigned transactions:', error)
    return { ...record, unsignedTxns: null, notice: NODE_UNAVAILABLE }
  }
}

/** Unsigned blank mC Token mints as base64 txns (each with a random lease so identical mints stay distinct). */
export async function withBlankMintTxns<T extends { mints: UnsignedBlankMint[] }>(plan: T) {
  try {
    const params = await suggestedParams()
    return { ...plan, unsignedTxns: encodeUnsigned(plan.mints.map((m) => blankMintTxn(m, params))) }
  } catch (error) {
    if (error instanceof AcademicError) throw error
    console.error('[blank-mc-tokens] could not build unsigned transactions:', error)
    return { ...plan, unsignedTxns: null, notice: NODE_UNAVAILABLE }
  }
}

/** Read-only chain check for a recorded blank mC Token (algod + indexer). Never signs or sends. */
export async function chainAssetReader(asaId: number, issuer: string): Promise<ChainAssetInfo> {
  const { algod, indexer } = chainEndpoints()
  const get = async (ep: typeof algod, path: string) => {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (ep.token) headers[ep.tokenHeader] = ep.token
    const res = await fetch(`${ep.base}${path}`, { headers, signal: AbortSignal.timeout(8000), cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }
  const asset = (await get(algod, `/v2/assets/${asaId}`)) as { params: Record<string, unknown> }
  const holding = (await get(algod, `/v2/accounts/${issuer}/assets/${asaId}`)) as { 'asset-holding'?: { amount?: number } }
  const txs = (await get(indexer, `/v2/assets/${asaId}/transactions?tx-type=acfg&limit=50`)) as {
    transactions?: Array<{ note?: string }>
  }
  const p = asset.params
  const addr = (v: unknown) => (typeof v === 'string' && v ? v : null)
  return {
    creator: String(p.creator ?? ''),
    total: BigInt(String(p.total ?? 0)),
    decimals: Number(p.decimals ?? -1),
    defaultFrozen: p['default-frozen'] === true,
    manager: addr(p.manager),
    freeze: addr(p.freeze),
    clawback: addr(p.clawback),
    reserve: addr(p.reserve),
    treasuryHolding: BigInt(holding['asset-holding']?.amount ?? 0),
    hasNote: (txs.transactions ?? []).some((t) => typeof t.note === 'string' && t.note.length > 0),
  }
}
