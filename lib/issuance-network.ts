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
  'metaBADGE issuance is TestNet only for now. MainNet is blocked until account recovery (lost-wallet reissue) is decided.'

/** True for any network name that is not clearly a test network (fail closed on MainNet-like names). */
export function isMainnetLike(network: string | null | undefined): boolean {
  const n = (network || '').trim().toLowerCase()
  return n === 'mainnet' || n.startsWith('mainnet') || n === 'main' || n.includes('mainnet')
}

export function assertNotMainnet(network: string | null | undefined): void {
  if (isMainnetLike(network)) throw new AcademicError(409, MAINNET_BLOCKED_MESSAGE)
}
