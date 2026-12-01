/**
 * Campus Treasury helpers: configured address and mC Token ASA id, seed amount,
 * and read-only ALGO / ASA balances. Never signs or sends a payment.
 */

import algosdk from 'algosdk'
import { algorandClient } from '@/lib/algorand-client'
import { getConfiguredNetwork } from '@/lib/algorand-network'
import { DEFAULT_TREASURY_SEED_ALGO } from '@/lib/storage/student-types'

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
 * Resolve the treasury address for a campus.
 * CAMPUS_TREASURY_ADDRESSES is email-style: "NTH:ADDRESS,2:ADDRESS".
 * NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS is a single-address fallback.
 */
export function treasuryAddressForCampus(campus: { id: number; code: string }): string | null {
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
        return algosdk.isValidAddress(addr) ? addr : null
      }
    }
  }
  const fallback = (process.env.NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS || '').trim()
  if (fallback && algosdk.isValidAddress(fallback)) return fallback
  return null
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
