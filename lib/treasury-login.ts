/**
 * Server-only: the Treasury-only login (treasury-auth-protocol-v1 section 7).
 *
 * A campus Treasury that signs a 'login' challenge with mC Badge Manager App (Badge Manager iOS), with
 * no Google session, gets the httpOnly mc_treasury_login cookie (lib/treasury-login-token.ts). It acts
 * as an admin session scoped to exactly one campus, the one picked before the QR whose resolved
 * Treasury (campus row, then CAMPUS_TREASURY_ADDRESSES, then NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS)
 * is the signer. On every request the campus must still exist, not be archived and still resolve to
 * the same Treasury; otherwise the login is no longer valid (fail closed).
 *
 * A Google admin token on the request always wins: when the x-metacampus-admin-token header or the
 * mc_admin_session cookie is present, the Treasury login cookie is ignored, so Google admins keep
 * exactly the same Approve gating (Google session plus the mc_treasury_auth step-up).
 */
import { createHmac, timingSafeEqual } from 'crypto'
import type { NextRequest } from 'next/server'
import type { Campus } from './academic-structure'
import type { AdminSessionPayload } from './admin-session-token'
import { ADMIN_COOKIE_NAME, ADMIN_TOKEN_HEADER } from './admin-session-token'
import { getAuthSessionSecret } from './admin-session-sign'
import { getCatalogStore } from './storage'
import { treasuryAddressForCampus } from './treasury'
import { TREASURY_LOGIN_COOKIE, TREASURY_LOGIN_PURPOSE, isTreasuryLoginPayload, type TreasuryLoginPayload } from './treasury-login-token'

export { TREASURY_LOGIN_COOKIE } from './treasury-login-token'

export type TreasuryLoginReason = 'missing' | 'invalid' | 'campus_missing' | 'campus_archived' | 'treasury_changed'

export type TreasuryLoginCheck =
  | { ok: true; payload: TreasuryLoginPayload; campus: Campus; session: AdminSessionPayload }
  | { ok: false; reason: TreasuryLoginReason }

/** True when the request carries a Google admin token (header or cookie), valid or not. Google then takes precedence. */
export function hasGoogleAdminToken(headers: Headers, getCookie: (name: string) => string | undefined): boolean {
  return Boolean(headers.get(ADMIN_TOKEN_HEADER)?.trim() || getCookie(ADMIN_COOKIE_NAME)?.trim())
}

/** Synchronous (Node crypto) check of the cookie's HMAC, purpose, shape and expiry. Same format as signToken. */
export function verifyTreasuryLoginCookieSync(value: string | undefined | null, nowSec: number = Math.floor(Date.now() / 1000)): TreasuryLoginPayload | null {
  try {
    const secret = getAuthSessionSecret()
    if (!value || !secret) return null
    const dot = value.indexOf('.')
    if (dot <= 0 || dot === value.length - 1) return null
    const body = value.slice(0, dot)
    const sig = value.slice(dot + 1)
    const expected = createHmac('sha256', secret).update(TREASURY_LOGIN_PURPOSE + '.' + body).digest('base64url')
    const a = Buffer.from(expected)
    const b = Buffer.from(sig)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    const data: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (!isTreasuryLoginPayload(data) || data.exp < nowSec) return null
    return data
  } catch {
    return null
  }
}

/** The admin-session shape for a Treasury-only login: never a super admin, scoped by campus id. */
export function treasuryLoginSession(payload: TreasuryLoginPayload, campus: Pick<Campus, 'id' | 'name'>): AdminSessionPayload {
  return {
    sub: 'treasury:' + payload.treasury,
    // Recorded as the actor (approvedBy, verifiedBy, updatedBy …). Not an email address.
    email: 'treasury:' + payload.treasury,
    name: 'Campus Treasury · ' + campus.name,
    role: 'campus_treasury',
    isSuperAdmin: false,
    campusScopes: [],
    provider: 'treasury',
    campusId: campus.id,
    treasury: payload.treasury,
    iat: payload.iat,
    exp: payload.exp,
  }
}

/** Full check of a login cookie value: token, then the campus as it is now. */
export async function checkTreasuryLoginValue(value: string | undefined | null): Promise<TreasuryLoginCheck> {
  if (!value) return { ok: false, reason: 'missing' }
  const payload = verifyTreasuryLoginCookieSync(value)
  if (!payload) return { ok: false, reason: 'invalid' }
  let campus: Campus
  try {
    campus = await getCatalogStore().getCampus(payload.campusId)
  } catch {
    return { ok: false, reason: 'campus_missing' }
  }
  if (campus.archivedAt) return { ok: false, reason: 'campus_archived' }
  const current = treasuryAddressForCampus(campus)
  if (!current || current !== payload.treasury) return { ok: false, reason: 'treasury_changed' }
  return { ok: true, payload, campus, session: treasuryLoginSession(payload, campus) }
}

/** The Treasury login on this request, if there is no Google admin token on it. */
export async function treasuryLoginFromRequest(request: NextRequest): Promise<TreasuryLoginCheck> {
  if (hasGoogleAdminToken(request.headers, (n) => request.cookies.get(n)?.value)) return { ok: false, reason: 'missing' }
  return checkTreasuryLoginValue(request.cookies.get(TREASURY_LOGIN_COOKIE)?.value)
}

/** Ids of the active campuses whose resolved Treasury is this address (campus row first, then the env fallbacks). */
export async function campusIdsForTreasury(address: string): Promise<number[]> {
  const campuses = await getCatalogStore().listCampuses()
  return campuses.filter((c) => !c.archivedAt && treasuryAddressForCampus(c) === address).map((c) => c.id)
}
