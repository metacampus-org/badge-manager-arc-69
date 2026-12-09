/** Server wiring for the badge-request routes (real stores, algod params and read-only chain checks). */
import algosdk from 'algosdk'
import { chainEndpoints } from './badge-chain-reader'
import type { BadgeRequestDeps, McTokenHolding, McTokenHoldings } from './badge-request-api'
import { AcademicError } from './academic-structure'
import { getConfiguredNetwork } from './algorand-network'
import { assertNotMainnetParams } from './issuance-network'
import { treasuryAddressForCampus } from './treasury'
import { getBadgeIssuanceStore, getBadgeRequestStore, getCatalogStore, getStudentStore } from './storage'
import { type BadgeIssuanceRecord, type SealGroupOnChain, LEGACY_SEAL_MESSAGE, MC_TOKEN_ASA_ID, encodeUnsigned, isCurrentSealGroup, sealTxns } from './badge-issuance'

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
    requests: getBadgeRequestStore(),
    // The Treasury is the issuer wallet this sprint.
    issuerForCampus: treasuryAddressForCampus,
    network: getConfiguredNetwork() || 'testnet',
    fetchParams: memoParams(),
    readHoldings: (q) => chainHoldingsReader(q.assetId, q.issuer, q.student),
    mcTokenAsaId: MC_TOKEN_ASA_ID,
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
 * in order [axfer with the seal note, afrz]. If algod is unreachable, return the record without
 * them and a generic notice; the raw error goes to the server log only. Refuses on MainNet.
 * A seal group stored in an earlier format gets no transactions and a notice to release it.
 */
export async function withUnsignedTxns(record: BadgeIssuanceRecord, fetchParams: ParamsFetcher = suggestedParams) {
  try {
    if (record.status === 'sealed' || record.status === 'released') return record
    if (!isCurrentSealGroup(record.seal)) return { ...record, unsignedTxns: null, notice: LEGACY_SEAL_MESSAGE }
    const params = await fetchParams()
    assertNotMainnetParams(params)
    return { ...record, unsignedTxns: encodeUnsigned(sealTxns(record.seal, params)) }
  } catch (error) {
    if (error instanceof AcademicError) throw error
    console.error('[badge-requests] could not build unsigned transactions:', error)
    return { ...record, unsignedTxns: null, notice: NODE_UNAVAILABLE }
  }
}

export const ASA_NOT_FOUND_MESSAGE = 'mC Token was not found on this network. Nothing was saved; check the network configuration.'

/**
 * Read-only mC Token check for one approval (algod). Never signs or sends.
 *
 * A REACHABLE algod that answers 404 for the asset is definitive: 409 ASA_NOT_FOUND_MESSAGE.
 * A 404 for an account's holding means that account has not opted in. Only a genuinely
 * unreachable node (network error, timeout, 5xx or other non-404 failure) throws a plain Error,
 * which approve turns into a 503 (nothing stored). fetchImpl is injectable for tests.
 */
export async function chainHoldingsReader(
  asaId: number,
  issuer: string,
  student: string,
  fetchImpl: typeof fetch = fetch
): Promise<McTokenHoldings> {
  const { algod } = chainEndpoints()
  const get = async (path: string, on404: () => unknown) => {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (algod.token) headers[algod.tokenHeader] = algod.token
    const res = await fetchImpl(`${algod.base}${path}`, { headers, signal: AbortSignal.timeout(8000), cache: 'no-store' })
    if (res.status === 404) return on404()
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }
  const asset = (await get(`/v2/assets/${asaId}`, () => {
    throw new AcademicError(409, ASA_NOT_FOUND_MESSAGE)
  })) as { params?: Record<string, unknown> }
  const holding = async (addr: string): Promise<McTokenHolding> => {
    const h = (await get(`/v2/accounts/${encodeURIComponent(addr)}/assets/${asaId}`, () => null)) as {
      'asset-holding'?: { amount?: number | string; 'is-frozen'?: boolean }
    } | null
    const ah = h?.['asset-holding']
    if (!ah) return { optedIn: false, amount: BigInt(0), frozen: false }
    return { optedIn: true, amount: BigInt(String(ah.amount ?? 0)), frozen: ah['is-frozen'] === true }
  }
  const p = asset.params ?? {}
  const addr = (v: unknown) => (typeof v === 'string' && v ? v : null)
  return {
    freeze: addr(p.freeze),
    clawback: addr(p.clawback),
    // Only a real integer counts. '' and null must not turn into 0 (Number('') === 0).
    decimals: typeof p.decimals === 'number' && Number.isInteger(p.decimals) ? p.decimals : null,
    student: await holding(student),
    treasury: await holding(issuer),
  }
}

/** Read-only chain check for a recorded seal group (indexer). Never signs or sends. fetchImpl is injectable for tests. */
export async function chainSealGroupReader(txId: string, fetchImpl: typeof fetch = fetch): Promise<SealGroupOnChain> {
  const { indexer } = chainEndpoints()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (indexer.token) headers[indexer.tokenHeader] = indexer.token
  const get = async (path: string, allow404 = false): Promise<any | null> => {
    const res = await fetchImpl(`${indexer.base}${path}`, { headers, signal: AbortSignal.timeout(8000), cache: 'no-store' })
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

export function parseIndexerSealTxn(t: Record<string, unknown>): SealGroupOnChain['transactions'][number] {
  const type = String(t['tx-type'] ?? '')
  const noteB64 = typeof t.note === 'string' ? t.note : ''
  const note = noteB64 ? Buffer.from(noteB64, 'base64').toString('utf8') : null
  const xfer = (t['asset-transfer-transaction'] ?? {}) as Record<string, unknown>
  const frz = (t['asset-freeze-transaction'] ?? {}) as Record<string, unknown>
  const assetId = Number(xfer['asset-id'] ?? frz['asset-id'] ?? 0) || null
  return {
    type,
    from: String(t.sender ?? ''),
    assetId,
    note,
    to: typeof xfer.receiver === 'string' ? xfer.receiver : null,
    // Indexer's asset-transfer `sender` is the clawback source (asnd); empty on a plain transfer.
    assetSender: typeof xfer.sender === 'string' && xfer.sender ? xfer.sender : null,
    amount: xfer.amount !== undefined ? BigInt(String(xfer.amount)) : undefined,
    target: typeof frz.address === 'string' ? frz.address : null,
    frozen: typeof frz['new-freeze-status'] === 'boolean' ? (frz['new-freeze-status'] as boolean) : undefined,
  }
}

/**
 * Read-only: has this wallet opted in to mC Token? true/false when algod answered (404 for the
 * holding = not opted in), null when algod could not be read. Never signs or sends.
 */
export async function chainStudentOptInReader(
  wallet: string,
  asaId: number,
  fetchImpl: typeof fetch = fetch
): Promise<boolean | null> {
  const { algod } = chainEndpoints()
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (algod.token) headers[algod.tokenHeader] = algod.token
  try {
    const res = await fetchImpl(`${algod.base}/v2/accounts/${encodeURIComponent(wallet)}/assets/${asaId}`, {
      headers,
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    })
    if (res.status === 404) return false
    if (!res.ok) return null
    const body = (await res.json()) as { 'asset-holding'?: unknown }
    return !!body?.['asset-holding']
  } catch {
    return null
  }
}
