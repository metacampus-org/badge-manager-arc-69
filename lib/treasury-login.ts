/**
 * Server-only: the Treasury-only login (treasury-auth-protocol-v1 section 7).
 *
 * A campus Treasury that signs a 'login' challenge with mC Badge Manager App (Badge Manager iOS), with
 * no Google session, gets the httpOnly mc_treasury_login cookie (lib/treasury-login-token.ts). It acts
 * as an admin session scoped to EVERY active campus whose resolved Treasury (campus row, then
 * CAMPUS_TREASURY_ADDRESSES, then NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS) is the signer. The campus
 * picked before the QR is only the entry point for the deep link. The set is recomputed on every
 * request, so changing a campus's Treasury or archiving it drops that campus; when no campus is left
 * the login is no longer valid (fail closed). One Treasury account (the holder of mC Token's freeze
 * and clawback roles) signs and writes for all of its campuses; per-campus roles are deferred.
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
import { loginScopeTreasuryForCampus, treasuryAddressForCampus } from './treasury'
import { getTreasuryLoginSessionRepo } from './treasury-login-store'
import { TREASURY_LOGIN_COOKIE, TREASURY_LOGIN_PURPOSE, isTreasuryLoginPayload, type TreasuryLoginPayload } from './treasury-login-token'

export { TREASURY_LOGIN_COOKIE } from './treasury-login-token'

export type TreasuryLoginReason = 'missing' | 'invalid' | 'ended' | 'campus_missing' | 'campus_archived' | 'treasury_changed'

export type TreasuryLoginCheck =
  | { ok: true; payload: TreasuryLoginPayload; campus: Campus; campuses: Campus[]; session: AdminSessionPayload }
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

/**
 * The campuses a Treasury login covers right now: every active campus whose resolved Treasury is the
 * address that signed in.
 */
export async function campusesForTreasuryLogin(address: string): Promise<Campus[]> {
  const campuses = await getCatalogStore().listCampuses()
  return campuses.filter((c) => !c.archivedAt && loginScopeTreasuryForCampus(c) === address)
}

/** The admin-session shape for a Treasury-only login: never a super admin, scoped by campus ids. */
export function treasuryLoginSession(payload: TreasuryLoginPayload, campuses: Array<Pick<Campus, 'id' | 'name'>>): AdminSessionPayload {
  const names = campuses.map((c) => c.name).join(', ')
  return {
    sub: 'treasury:' + payload.treasury,
    // Recorded as the actor (approvedBy, verifiedBy, updatedBy …). Not an email address.
    email: 'treasury:' + payload.treasury,
    name: 'Campus Treasury · ' + names,
    role: 'campus_treasury',
    isSuperAdmin: false,
    campusScopes: [],
    provider: 'treasury',
    campusId: campuses[0]?.id,
    campusIds: campuses.map((c) => c.id),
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
  // Server-side record: ended by logout, or invalidated by a Treasury change / archive of its campuses.
  try {
    if (!(await (await getTreasuryLoginSessionRepo()).isActive(payload.loginId, payload.treasury))) return { ok: false, reason: 'ended' }
  } catch {
    return { ok: false, reason: 'ended' }
  }
  let campuses: Campus[]
  try {
    campuses = await campusesForTreasuryLogin(payload.treasury)
  } catch {
    return { ok: false, reason: 'campus_missing' }
  }
  // A campus whose Treasury changed or that was archived (and maybe came back) since this login
  // was issued no longer belongs to it.
  try {
    const unchanged = await (await getTreasuryLoginSessionRepo()).unchangedCampuses(payload.loginId)
    campuses = campuses.filter((c) => unchanged.has(c.id))
  } catch {
    return { ok: false, reason: 'ended' }
  }
  if (campuses.length === 0) return { ok: false, reason: 'treasury_changed' }
  const campus = campuses.find((c) => c.id === payload.campusId) ?? campuses[0]
  return { ok: true, payload, campus, campuses, session: treasuryLoginSession(payload, campuses) }
}

/** The Treasury login on this request, if there is no Google admin token on it. */
export async function treasuryLoginFromRequest(request: NextRequest): Promise<TreasuryLoginCheck> {
  if (hasGoogleAdminToken(request.headers, (n) => request.cookies.get(n)?.value)) return { ok: false, reason: 'missing' }
  return checkTreasuryLoginValue(request.cookies.get(TREASURY_LOGIN_COOKIE)?.value)
}

/** Ids of the active campuses in Treasury-login scope for this address (campus row, then CAMPUS_TREASURY_ADDRESSES; no global fallback). */
export async function campusIdsForTreasury(address: string): Promise<number[]> {
  return (await campusesForTreasuryLogin(address)).map((c) => c.id)
}

/** Server-side check that a login cookie is still active (not ended by logout, not invalidated). */
export async function treasuryLoginActive(loginId: string, treasury: string): Promise<boolean> {
  try {
    return await (await getTreasuryLoginSessionRepo()).isActive(loginId, treasury)
  } catch {
    return false
  }
}

/** L2: the login is still active and this campus's leftGen is unchanged since the login was issued. */
export async function treasuryLoginCoversCampus(loginId: string, treasury: string, campusId: number): Promise<boolean> {
  try {
    const repo = await getTreasuryLoginSessionRepo()
    if (!(await repo.isActive(loginId, treasury))) return false
    return (await repo.unchangedCampuses(loginId)).has(campusId)
  } catch {
    return false
  }
}
