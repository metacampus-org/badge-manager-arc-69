/**
 * Treasury-only login token (the mc_treasury_login cookie). Edge- and Node-safe: Web Crypto HMAC
 * from admin-session-sign with its own purpose string, so the token never verifies as a Google
 * admin session, an OAuth state or a step-up mc_treasury_auth cookie (and the reverse).
 *
 * Payload { kind: 'treasury-login', loginId, campusId, treasury, iat, exp }. The signature and expiry
 * are checked here (middleware can do that much); the routes also check that the campus still
 * exists, is not archived and still resolves to the same Treasury (lib/treasury-login.ts).
 *
 * No AUTH_SESSION_SECRET (or one under 32 characters) means no token is issued or accepted.
 */
import { getAuthSessionSecret, signToken, verifyToken } from '@/lib/admin-session-sign'
import { TREASURY_LOGIN_COOKIE } from '@/lib/treasury-messages'

export { TREASURY_LOGIN_COOKIE }

export const TREASURY_LOGIN_PURPOSE = 'mc-treasury-login-v1'

/** One hour. A new Treasury sign-in is needed after that. */
export const TREASURY_LOGIN_TTL_SEC = 60 * 60

export interface TreasuryLoginPayload {
  kind: 'treasury-login'
  /** Random id of this login (32 lowercase hex). */
  loginId: string
  campusId: number
  treasury: string
  iat: number
  exp: number
}

function isPayload(data: unknown): data is TreasuryLoginPayload {
  const d = data as Partial<TreasuryLoginPayload> | null
  return (
    !!d &&
    d.kind === 'treasury-login' &&
    typeof d.loginId === 'string' &&
    /^[0-9a-f]{32}$/.test(d.loginId) &&
    typeof d.campusId === 'number' &&
    Number.isSafeInteger(d.campusId) &&
    d.campusId > 0 &&
    typeof d.treasury === 'string' &&
    /^[A-Z2-7]{58}$/.test(d.treasury) &&
    typeof d.iat === 'number' &&
    typeof d.exp === 'number'
  )
}

export async function signTreasuryLoginToken(
  input: { loginId: string; campusId: number; treasury: string },
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<{ token: string; exp: number } | null> {
  const secret = getAuthSessionSecret()
  if (!secret) return null
  const exp = nowSec + TREASURY_LOGIN_TTL_SEC
  const payload: TreasuryLoginPayload = { kind: 'treasury-login', loginId: input.loginId, campusId: input.campusId, treasury: input.treasury, iat: nowSec, exp }
  return { token: await signToken(payload as unknown as Record<string, unknown>, secret, TREASURY_LOGIN_PURPOSE), exp }
}

/** Signature, purpose, shape and expiry only. Null when any of them fails. */
export async function verifyTreasuryLoginToken(token: string | undefined | null): Promise<TreasuryLoginPayload | null> {
  if (!token) return null
  const data = await verifyToken<TreasuryLoginPayload>(token, getAuthSessionSecret(), TREASURY_LOGIN_PURPOSE)
  return isPayload(data) ? data : null
}

export { isPayload as isTreasuryLoginPayload }
