/**
 * Network guard for the metaBADGE issuance builders (the seal group: an mC Token transfer with
 * the seal note, then a freeze of the student's holding).
 *
 * TESTNET ONLY. The Treasury keeps manager, freeze and clawback on mC Token. Clawback is used
 * only as the Treasury's transfer mechanism for a student's later metaBADGEs (see
 * docs/second-badge-transfer.md). Account recovery is pending next release.
 *
 * MainNet stays BLOCKED in code ("MainNet is not supported in this release"): a configured
 * MainNet name, or algod params with a MainNet genesis id or hash, are refused with 409 before
 * anything is stored. Do not add a MainNet config path.
 */
import { AcademicError } from './academic-structure'

export const MAINNET_BLOCKED_MESSAGE =
  'MainNet is not supported in this release. metaBADGE issuance is TestNet only; account recovery and reissue are pending next release.'

/** True for any network name that is not clearly a test network (fail closed on MainNet-like names). */
export function isMainnetLike(network: string | null | undefined): boolean {
  const n = (network || '').trim().toLowerCase()
  return n === 'mainnet' || n.startsWith('mainnet') || n === 'main' || n.includes('mainnet')
}

export function assertNotMainnet(network: string | null | undefined): void {
  if (isMainnetLike(network)) throw new AcademicError(409, MAINNET_BLOCKED_MESSAGE)
}

/**
 * Official Algorand MainNet genesis hash (base64). Used only to refuse MainNet
 * suggested params; this is not a MainNet config path and is never used to connect.
 */
export const MAINNET_GENESIS_HASH_B64 = 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8='

function genesisHashB64(hash: Uint8Array | Buffer | string | null | undefined): string | null {
  if (!hash) return null
  if (typeof hash === 'string') {
    const t = hash.trim()
    return t || null
  }
  return Buffer.from(hash).toString('base64')
}

/** True when algod suggested params are MainNet, even if the configured name says testnet. */
export function isMainnetParams(params: { genesisID?: string; genesisHash?: Uint8Array | Buffer | string }): boolean {
  const id = (params.genesisID || '').trim().toLowerCase()
  if (id.startsWith('mainnet')) return true
  const hash = genesisHashB64(params.genesisHash)
  return !!hash && hash === MAINNET_GENESIS_HASH_B64
}

export function assertNotMainnetParams(params: { genesisID?: string; genesisHash?: Uint8Array | Buffer | string }): void {
  if (isMainnetParams(params)) throw new AcademicError(409, MAINNET_BLOCKED_MESSAGE)
}

export type GenesisParams = { genesisID?: string; genesisHash?: Uint8Array | Buffer | string }

export const NETWORK_UNCONFIRMED_MESSAGE =
  'Algorand node unavailable: could not confirm the network is not MainNet. Nothing was saved; try again.'

/**
 * Fetch algod params and refuse MainNet (genesis-id or genesis hash) BEFORE anything is
 * persisted. Fails closed: if the params cannot be read, 503 and nothing is stored.
 * Read-only; never signs or sends.
 */
export async function confirmNotMainnetParams<T extends GenesisParams>(fetchParams: () => Promise<T>): Promise<T> {
  let params: T
  try {
    params = await fetchParams()
  } catch (error) {
    if (error instanceof AcademicError) throw error
    console.error('[issuance-network] could not read algod params:', error)
    throw new AcademicError(503, NETWORK_UNCONFIRMED_MESSAGE)
  }
  assertNotMainnetParams(params)
  return params
}
