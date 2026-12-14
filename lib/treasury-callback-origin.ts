/**
 * Server-only: the callback origin put in the campus Treasury QR (treasury-auth-protocol-v1, both
 * the Google step-up and the Treasury-only login). mC Badge Manager App posts the signed sign-in to
 * <origin>/api/auth/treasury/callback, so the origin must be this site as the phone reaches it.
 *
 * Order: MC_MANAGER_CALLBACK_BASE_URL, then MC_WALLET_CALLBACK_BASE_URL, then NEXT_PUBLIC_PORTAL_URL,
 * then (only when NODE_ENV is development) the machine's LAN IPv4 and PORT. The value must be an
 * origin (scheme://host[:port], a trailing slash is stripped; no path, query or fragment) and https
 * outside development. Anything else throws ServerMisconfiguredError with text that names
 * MC_MANAGER_CALLBACK_BASE_URL. The mC Wallet student sign-in keeps its own resolveCallbackBaseUrl().
 */
import { ServerMisconfiguredError, findFirstLanIpv4 } from './mc-wallet-auth'

export type TreasuryCallbackOriginSource =
  | 'MC_MANAGER_CALLBACK_BASE_URL'
  | 'MC_WALLET_CALLBACK_BASE_URL'
  | 'NEXT_PUBLIC_PORTAL_URL'
  | 'LAN auto-detect'

export const TREASURY_CALLBACK_ORIGIN_VARS = ['MC_MANAGER_CALLBACK_BASE_URL', 'MC_WALLET_CALLBACK_BASE_URL', 'NEXT_PUBLIC_PORTAL_URL'] as const

export const TREASURY_CALLBACK_NOT_SET_MESSAGE =
  "MC_MANAGER_CALLBACK_BASE_URL is not set. Set it to this site's https origin (for example https://demo.metacampus.org) so mC Badge Manager App can send the Treasury sign-in back."

type Env = Record<string, string | undefined>

function normalize(name: TreasuryCallbackOriginSource, raw: string, dev: boolean): string {
  const value = raw.trim().replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ServerMisconfiguredError(`${name} is not a valid URL. Set MC_MANAGER_CALLBACK_BASE_URL to this site's origin, for example https://demo.metacampus.org.`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ServerMisconfiguredError(`${name} must be an https origin. Set MC_MANAGER_CALLBACK_BASE_URL, for example https://demo.metacampus.org.`)
  }
  if (url.protocol === 'http:' && !dev) {
    throw new ServerMisconfiguredError(`${name} must use https outside development. Set MC_MANAGER_CALLBACK_BASE_URL to this site's https origin.`)
  }
  if (url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash || value !== url.origin) {
    throw new ServerMisconfiguredError(`${name} must be an origin only (scheme://host[:port], no path). Set MC_MANAGER_CALLBACK_BASE_URL, for example https://demo.metacampus.org.`)
  }
  return url.origin
}

/** Resolve and validate the Treasury callback origin. env and lan are injectable for tests. */
export function resolveTreasuryCallbackOrigin(
  env: Env = process.env,
  lan: () => string | null = findFirstLanIpv4
): { origin: string; source: TreasuryCallbackOriginSource } {
  const dev = env.NODE_ENV === 'development'
  for (const name of TREASURY_CALLBACK_ORIGIN_VARS) {
    const raw = env[name]?.trim()
    if (raw) return { origin: normalize(name, raw, dev), source: name }
  }
  if (!dev) throw new ServerMisconfiguredError(TREASURY_CALLBACK_NOT_SET_MESSAGE)
  const ip = lan()
  if (!ip) {
    throw new ServerMisconfiguredError('Could not detect a LAN IPv4 address for the Treasury QR. Set MC_MANAGER_CALLBACK_BASE_URL (for example http://192.0.2.10:3000 in development).')
  }
  return { origin: `http://${ip}:${env.PORT?.trim() || '3000'}`, source: 'LAN auto-detect' }
}
