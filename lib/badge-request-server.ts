/** Server wiring for the badge-request routes (real stores, chain reader and algod params). */
import algosdk from 'algosdk'
import { getBadgeAppId } from './app-ids'
import { chainEndpoints, readChainBadgeRequests } from './badge-chain-reader'
import type { BadgeRequestDeps } from './badge-request-api'
import { AcademicError } from './academic-structure'
import { getConfiguredNetwork } from './algorand-network'
import { assertNotMainnetParams } from './issuance-network'
import { isStudentIdVerifyEnabled } from './student-id-verify'
import { treasuryAddressForCampus } from './treasury'
import { getBadgeIssuanceStore, getBlankMcTokenStore, getCatalogStore, getStudentStore } from './storage'
import { type BadgeIssuanceRecord, type SealGroupOnChain, encodeUnsigned, sealTxns } from './badge-issuance'
import { blankMintTxn, type BlankMcTokenDeps, type ChainAssetInfo, type UnsignedBlankMint } from './blank-mc-tokens'

/** One algod params fetch per request (the approve guard and the unsigned txns share it). */
function memoParams(): ParamsFetcher {
  let pending: Promise<algosdk.SuggestedParams> | null = null
  return () => {
    if (!pending) {
      pending = suggestedParams()
      pending.catch(() => {
        pending = null
      })
    }
    return pending
  }
}

export function badgeRequestDeps(): BadgeRequestDeps & { fetchParams: ParamsFetcher } {
  return {
    catalog: getCatalogStore(),
    students: getStudentStore(),
    issuances: getBadgeIssuanceStore(),
    readChain: () => readChainBadgeRequests(getBadgeAppId()),
    // The Treasury is the issuer wallet this sprint.
    issuerForCampus: treasuryAddressForCampus,
    studentIdVerify: isStudentIdVerifyEnabled(),
    network: getConfiguredNetwork() || 'testnet',
    fetchParams: memoParams(),
  }
}

export function blankMcTokenDeps(): BlankMcTokenDeps {
  return {
    catalog: getCatalogStore(),
    pool: getBlankMcTokenStore(),
    issuerForCampus: treasuryAddressForCampus,
    network: getConfiguredNetwork() || 'testnet',
    fetchParams: suggestedParams,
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
  const params: algosdk.SuggestedParams = {
    flatFee: true,
    fee: BigInt(p['min-fee']),
    minFee: BigInt(p['min-fee']),
    firstValid: BigInt(p['last-round']),
    lastValid: BigInt(p['last-round'] + VALID_ROUNDS),
    genesisID: p['genesis-id'],
    genesisHash: Buffer.from(p['genesis-hash'], 'base64'),
  }
  assertNotMainnetParams(params)
  return params
}

export type ParamsFetcher = () => Promise<algosdk.SuggestedParams>

const NODE_UNAVAILABLE =
  'Node unavailable: unsigned transactions were not built. The stored plan is unchanged; try again.'

/**
 * Add base64 unsigned transactions (msgpack) for wallets, valid for ~1000 rounds: the seal group
 * in order [acfg seal, axfer, afrz]. If algod is unreachable, return the record without them and
 * a generic notice; the raw error goes to the server log only. Refuses on MainNet.
 */
export async function withUnsignedTxns(record: BadgeIssuanceRecord, fetchParams: ParamsFetcher = suggestedParams) {
  try {
    if (record.status === 'sealed' || record.status === 'released') return record
    const params = await fetchParams()
    assertNotMainnetParams(params)
    return { ...record, unsignedTxns: encodeUnsigned(sealTxns(record.seal, params)) }
  } catch (error) {
    if (error instanceof AcademicError) throw error
    console.error('[badge-requests] could not build unsigned transactions:', error)
    return { ...record, unsignedTxns: null, notice: NODE_UNAVAILABLE }
  }
}

/** Unsigned blank mC Token mints as base64 txns (each with a random lease so identical mints stay distinct). */
export async function withBlankMintTxns<T extends { mints: UnsignedBlankMint[] }>(plan: T, fetchParams: ParamsFetcher = suggestedParams) {
  try {
    const params = await fetchParams()
    assertNotMainnetParams(params)
    return { ...plan, unsignedTxns: encodeUnsigned(plan.mints.map((m) => blankMintTxn(m, params))) }
  } catch (error) {
    if (error instanceof AcademicError) throw error
    console.error('[blank-mc-tokens] could not build unsigned transactions:', error)
    return { ...plan, unsignedTxns: null, notice: NODE_UNAVAILABLE }
  }
}

export const ASA_NOT_FOUND_MESSAGE = 'ASA not found on chain. Nothing was recorded; check the ASA id and network.'

/**
 * Read-only chain check for a recorded blank mC Token (algod + indexer). Never signs or sends.
 *
 * A REACHABLE algod that answers 404 for the asset is definitive: 409 ASA_NOT_FOUND_MESSAGE,
 * and the caller stores nothing. A 404 for the issuer's holding means the Treasury does not
 * hold it (holding 0, which the blank-token checks refuse with 409). Only a genuinely
 * unreachable node (network error, timeout, 5xx or other non-404 failure) throws a plain
 * Error, which the caller records as not chain-verified. fetchImpl is injectable for tests.
 */
export async function chainAssetReader(asaId: number, issuer: string, fetchImpl: typeof fetch = fetch): Promise<ChainAssetInfo> {
  const { algod, indexer } = chainEndpoints()
  const get = async (ep: typeof algod, path: string, on404?: () => unknown) => {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (ep.token) headers[ep.tokenHeader] = ep.token
    const res = await fetchImpl(`${ep.base}${path}`, { headers, signal: AbortSignal.timeout(8000), cache: 'no-store' })
    if (res.status === 404 && on404) return on404()
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }
  const asset = (await get(algod, `/v2/assets/${asaId}`, () => {
    throw new AcademicError(409, ASA_NOT_FOUND_MESSAGE)
  })) as { params: Record<string, unknown> }
  const holding = (await get(algod, `/v2/accounts/${issuer}/assets/${asaId}`, () => ({ 'asset-holding': { amount: 0 } }))) as {
    'asset-holding'?: { amount?: number }
  }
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

/** Read-only chain check for a recorded seal group (indexer). Never signs or sends. */
export async function chainSealGroupReader(txId: string): Promise<SealGroupOnChain> {
  const { indexer } = chainEndpoints()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (indexer.token) headers[indexer.tokenHeader] = indexer.token
  const get = async (path: string, allow404 = false): Promise<any | null> => {
    const res = await fetch(`${indexer.base}${path}`, { headers, signal: AbortSignal.timeout(8000), cache: 'no-store' })
    if (allow404 && res.status === 404) return null
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }

  const one = await get(`/v2/transactions/${encodeURIComponent(txId)}`, true)
  if (!one || !one.transaction) {
    return { confirmed: false, txId, transactions: [], notFound: true }
  }
  const first = one.transaction as Record<string, unknown>
  const groupId = typeof first.group === 'string' && first.group ? first.group : null
  let raw: Record<string, unknown>[] = [first]
  if (groupId) {
    const page = await get(`/v2/transactions?group-id=${encodeURIComponent(groupId)}&limit=16`)
    const list = (page?.transactions as Record<string, unknown>[] | undefined) ?? [first]
    list.sort((a, b) => Number(a['intra-round-offset'] ?? 0) - Number(b['intra-round-offset'] ?? 0))
    raw = list
  }
  const confirmed =
    raw.length > 0 && raw.every((t) => typeof t['confirmed-round'] === 'number' && Number(t['confirmed-round']) > 0)
  return { confirmed, txId, transactions: raw.map(parseIndexerSealTxn) }
}

function parseIndexerSealTxn(t: Record<string, unknown>): SealGroupOnChain['transactions'][number] {
  const type = String(t['tx-type'] ?? '')
  const noteB64 = typeof t.note === 'string' ? t.note : ''
  const note = noteB64 ? Buffer.from(noteB64, 'base64').toString('utf8') : null
  const cfg = (t['asset-config-transaction'] ?? {}) as Record<string, unknown>
  const xfer = (t['asset-transfer-transaction'] ?? {}) as Record<string, unknown>
  const frz = (t['asset-freeze-transaction'] ?? {}) as Record<string, unknown>
  const assetId = Number(cfg['asset-id'] ?? xfer['asset-id'] ?? frz['asset-id'] ?? t['created-asset-index'] ?? 0) || null
  const cfgParams = (cfg.params && typeof cfg.params === 'object' ? cfg.params : cfg) as Record<string, unknown>
  const addr = (v: unknown) => (typeof v === 'string' && v ? v : null)
  return {
    type,
    from: String(t.sender ?? ''),
    assetId,
    note,
    to: typeof xfer.receiver === 'string' ? xfer.receiver : null,
    amount: xfer.amount !== undefined ? BigInt(String(xfer.amount)) : undefined,
    target: typeof frz.address === 'string' ? frz.address : null,
    frozen: typeof frz['new-freeze-status'] === 'boolean' ? (frz['new-freeze-status'] as boolean) : undefined,
    manager: addr(cfgParams.manager),
    freeze: addr(cfgParams.freeze),
    clawback: addr(cfgParams.clawback),
    reserve: addr(cfgParams.reserve),
  }
}
