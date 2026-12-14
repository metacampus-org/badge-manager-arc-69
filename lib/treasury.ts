/**
 * Campus Treasury helpers: resolved address (campus row first, env fallbacks), mC Token ASA id, seed amount,
 * and read-only ALGO / ASA balances. Never signs or sends a payment.
 */

import algosdk from 'algosdk'
import { algorandClient } from '@/lib/algorand-client'
import { getConfiguredNetwork } from '@/lib/algorand-network'
import { DEFAULT_TREASURY_SEED_ALGO } from '@/lib/storage/student-types'
import { TREASURY_NOT_CONFIGURED_MESSAGE, type TreasurySource } from '@/lib/treasury-messages'

export { TREASURY_NOT_CONFIGURED_MESSAGE, TREASURY_SOURCE_LABEL, type TreasurySource } from '@/lib/treasury-messages'

/** What the resolver needs from a campus row. treasuryAddress is the stored address (null = unset). */
export interface CampusTreasuryRef {
  id: number
  code: string
  treasuryAddress?: string | null
}

export const MC_TOKEN_NOT_CONFIGURED = 'not configured'
export const TREASURY_NOT_CONFIGURED = 'not configured'

export function treasurySeedMicroAlgos(): number {
  const raw = (process.env.TREASURY_SEED_ALGO || '').trim()
  if (!raw) return Math.round(DEFAULT_TREASURY_SEED_ALGO * 1_000_000)
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0 || n > 100) return Math.round(DEFAULT_TREASURY_SEED_ALGO * 1_000_000)
  return Math.round(n * 1_000_000)
}

export function configuredMcTokenAsaId(): number | null {
  const raw = (process.env.NEXT_PUBLIC_MC_TOKEN_ASA_ID || '').trim()
  if (!raw) return null
  if (!/^\d+$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/**
 * Resolve the Treasury address for a campus, in this order:
 *   1. the campus row (campuses.treasuryAddress, set by a super admin in Campuses);
 *   2. CAMPUS_TREASURY_ADDRESSES, email-style: "NTH:ADDRESS,2:ADDRESS" (campus id or code);
 *   3. NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS, a single-address fallback.
 * Pass the campus as read from the catalog store (getCampus / listCampuses include
 * treasuryAddress). A stored value that is not a valid address is ignored and the env fallbacks
 * apply. As before, a CAMPUS_TREASURY_ADDRESSES entry that matches the campus but holds an invalid
 * address resolves to null (no fallback). Address only: nothing here signs or sends.
 */
export function resolveCampusTreasury(campus: CampusTreasuryRef): { address: string; source: TreasurySource } | null {
  const stored = typeof campus.treasuryAddress === 'string' ? campus.treasuryAddress.trim() : ''
  if (stored && algosdk.isValidAddress(stored)) return { address: stored, source: 'campus' }

  const map = (process.env.CAMPUS_TREASURY_ADDRESSES || '').trim()
  if (map) {
    for (const part of map.split(',')) {
      const trimmed = part.trim()
      const colon = trimmed.indexOf(':')
      if (colon <= 0) continue
      const key = trimmed.slice(0, colon).trim()
      const addr = trimmed.slice(colon + 1).trim()
      if (!key || !addr) continue
      if (key === String(campus.id) || key.toLowerCase() === campus.code.toLowerCase()) {
        return algosdk.isValidAddress(addr) ? { address: addr, source: 'env-map' } : null
      }
    }
  }
  const fallback = (process.env.NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS || '').trim()
  if (fallback && algosdk.isValidAddress(fallback)) return { address: fallback, source: 'env-default' }
  return null
}

/**
 * The Treasury address that decides Treasury-LOGIN scope for a campus: the campus row first, then
 * CAMPUS_TREASURY_ADDRESSES. The global NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS fallback is not counted,
 * because it would put every campus without its own Treasury into one login. Approve keeps
 * resolveCampusTreasury (with the fallback) as before.
 */
export function loginScopeTreasuryForCampus(campus: CampusTreasuryRef): string | null {
  const r = resolveCampusTreasury(campus)
  return r && r.source !== 'env-default' ? r.address : null
}

/** The resolved Treasury address for a campus (see resolveCampusTreasury), or null when none is configured. */
export function treasuryAddressForCampus(campus: CampusTreasuryRef): string | null {
  return resolveCampusTreasury(campus)?.address ?? null
}

/** Treasury summary added to campus API rows: the resolved address and its source, or the not-configured message. */
export function describeCampusTreasury(campus: CampusTreasuryRef): {
  address: string | null
  source: TreasurySource | null
  message: string | null
} {
  const r = resolveCampusTreasury(campus)
  return r ? { address: r.address, source: r.source, message: null } : { address: null, source: null, message: TREASURY_NOT_CONFIGURED_MESSAGE }
}

export interface TreasuryBalances {
  treasuryAddress: string | null
  treasuryConfigured: boolean
  algoMicroAlgos: number | null
  algo: number | null
  mcTokenAsaId: number | null
  mcToken: number | string
  network: string
  error?: string
}

function micro(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return null
}

function assetsOf(account: Record<string, unknown>): Array<Record<string, unknown>> {
  const assets = (account.assets || account['assets']) as unknown
  return Array.isArray(assets) ? (assets as Array<Record<string, unknown>>) : []
}

function assetIdOf(a: Record<string, unknown>): number | null {
  return micro(a['asset-id'] ?? a.assetId ?? a['assetId'])
}

function assetAmountOf(a: Record<string, unknown>): number {
  return micro(a.amount) ?? 0
}

export async function readTreasuryBalances(address: string | null): Promise<TreasuryBalances> {
  const network = getConfiguredNetwork() || 'testnet'
  const asaId = configuredMcTokenAsaId()
  const mcToken: number | string = asaId ? 0 : MC_TOKEN_NOT_CONFIGURED
  if (!address) {
    return {
      treasuryAddress: null,
      treasuryConfigured: false,
      algoMicroAlgos: null,
      algo: null,
      mcTokenAsaId: asaId,
      mcToken: asaId ? MC_TOKEN_NOT_CONFIGURED : MC_TOKEN_NOT_CONFIGURED,
      network,
    }
  }

  const base: TreasuryBalances = {
    treasuryAddress: address,
    treasuryConfigured: true,
    algoMicroAlgos: null,
    algo: null,
    mcTokenAsaId: asaId,
    mcToken,
    network,
  }

  try {
    let account: Record<string, unknown> | null = null
    try {
      account = (await algorandClient.getAccountInfo(address)) as Record<string, unknown>
    } catch {
      try {
        const lookup = (await algorandClient.getIndexer().lookupAccountByID(address).do()) as unknown as {
          account?: Record<string, unknown>
        } & Record<string, unknown>
        account = (lookup.account || lookup) as Record<string, unknown>
      } catch (e) {
        console.error('[treasury] account lookup failed', e)
        return { ...base, error: 'Unable to read treasury account right now' }
      }
    }
    if (!account) {
      return { ...base, error: 'Treasury account was not found' }
    }
    const algoMicro =
      micro(account.amount) ?? micro((account as { ['amount-without-pending-rewards']?: unknown })['amount-without-pending-rewards'])
    if (algoMicro == null) {
      return { ...base, error: 'Treasury account had no ALGO balance field' }
    }
    let token: number | string = asaId ? 0 : MC_TOKEN_NOT_CONFIGURED
    if (asaId) {
      const holding = assetsOf(account).find((a) => assetIdOf(a) === asaId)
      token = holding ? assetAmountOf(holding) : 0
    }
    return {
      ...base,
      algoMicroAlgos: algoMicro,
      algo: algoMicro / 1_000_000,
      mcToken: token,
    }
  } catch (e) {
    console.error('[treasury] balance read failed', e)
    return { ...base, error: 'Unable to read treasury balances right now' }
  }
}
