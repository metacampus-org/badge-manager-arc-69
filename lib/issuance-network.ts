/**
 * Network guard for the metaBADGE issuance builders (blank mC Token mints and seals).
 *
 * INTERIM, TESTNET ONLY. The blank mC Tokens and the seal keep manager, freeze and
 * clawback = the Treasury. On TestNet the Treasury can therefore still edit a
 * metaBADGE's note or unfreeze a student's holding after the seal. That is a known
 * interim gap, accepted by CoS for TestNet only (sprint scope; not a decision by George).
 *
 * TODO(MainNet): MainNet stays BLOCKED until George decides account recovery
 * (a lost-wallet reissue path, i.e. a clawback restricted to moving the badge to the
 * same student's new wallet) and what happens to manager/freeze after the seal.
 * Clearing the manager would make a clawback permanent and close that decision, so it is
 * deliberately NOT done here. Deferred: there are no accounts yet. Do not add a MainNet
 * config path until then.
 */
import { AcademicError } from './academic-structure'

export const MAINNET_BLOCKED_MESSAGE =
  'metaBADGE issuance is TestNet only for now. MainNet is blocked and is not targeted this release; account recovery and reissue are pending next release.'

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
