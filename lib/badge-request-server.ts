/** Server wiring for the badge-request routes (real stores, chain reader and algod params). */
import algosdk from 'algosdk'
import { getBadgeAppId } from './app-ids'
import { chainEndpoints, readChainBadgeRequests } from './badge-chain-reader'
import type { BadgeRequestDeps } from './badge-request-api'
import { getConfiguredNetwork } from './algorand-network'
import { isStudentIdVerifyEnabled } from './student-id-verify'
import { treasuryAddressForCampus } from './treasury'
import { getBadgeIssuanceStore, getCatalogStore, getStudentStore } from './storage'
import { type BadgeIssuanceRecord, deliveryTxns, encodeUnsigned, mintTxn } from './badge-issuance'

export function badgeRequestDeps(): BadgeRequestDeps {
  return {
    catalog: getCatalogStore(),
    students: getStudentStore(),
    issuances: getBadgeIssuanceStore(),
    readChain: () => readChainBadgeRequests(getBadgeAppId()),
    // Proposal v3: the Treasury is the issuer wallet this sprint.
    issuerForCampus: treasuryAddressForCampus,
    studentIdVerify: isStudentIdVerifyEnabled(),
    network: getConfiguredNetwork() || 'testnet',
  }
}

const VALID_ROUNDS = 1000

async function suggestedParams(): Promise<algosdk.SuggestedParams> {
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

/**
 * Add base64 unsigned transactions (msgpack) for wallets, valid for ~1000 rounds.
 * If algod is unreachable, return the record without them and a generic notice; the raw
 * error goes to the server log only.
 */
export async function withUnsignedTxns(record: BadgeIssuanceRecord) {
  try {
    const params = await suggestedParams()
    if (record.status === 'mint_queued') {
      return { ...record, unsignedTxns: encodeUnsigned([mintTxn(record.mint, params)]) }
    }
    if (record.delivery) {
      return { ...record, unsignedTxns: encodeUnsigned(deliveryTxns(record.delivery, params)) }
    }
    return record
  } catch (error) {
    console.error('[badge-requests] could not build unsigned transactions:', error)
    return { ...record, unsignedTxns: null, notice: 'Node unavailable: unsigned transactions were not built. The stored plan is unchanged; try again.' }
  }
}
