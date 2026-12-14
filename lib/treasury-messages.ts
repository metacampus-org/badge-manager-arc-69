/**
 * Campus Treasury copy shared by the API routes and the client pages. No imports, so client
 * components can use it without pulling in algosdk or the storage layer.
 */

/** Shown wherever a campus has no Treasury address (API error text and UI). */
export const TREASURY_NOT_CONFIGURED_MESSAGE = 'Treasury not configured — super admin can set it in Campuses'

/** Where a campus Treasury address came from: the campus row, the per-campus env map, or the single env default. */
export type TreasurySource = 'campus' | 'env-map' | 'env-default'

export const TREASURY_SOURCE_LABEL: Record<TreasurySource, string> = {
  campus: 'Set in Campuses',
  'env-map': 'Env fallback (CAMPUS_TREASURY_ADDRESSES)',
  'env-default': 'Env fallback (NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS)',
}

/** 403 on Approve and Record seal without a valid Treasury sign-in for the request's campus. */
export const TREASURY_AUTH_REQUIRED_MESSAGE = 'Sign in with Badge Manager iOS as the campus Treasury'

/** 403 when the address that signed the Treasury sign-in is not the campus Treasury. */
export const SIGNER_NOT_TREASURY_MESSAGE = "Signer is not this campus's Treasury"

/** Name of the browser cookie that carries a verified Treasury sign-in (treasury-auth-protocol-v1 section 5). */
export const TREASURY_AUTH_COOKIE = 'mc_treasury_auth'

/** Shown when a Treasury-only login is signed by an account that is the Treasury of no campus (no session is created). */
export const TREASURY_LOGIN_NO_CAMPUS_MESSAGE = "This wallet isn't the Treasury for any campus."

/** 403 on routes a Treasury-only login may not use (students, seeds, super-admin tools, and so on). */
export const TREASURY_LOGIN_NOT_ALLOWED_MESSAGE = 'Not available when signed in as a campus Treasury. Sign in with Google for this.'

/** Treasury-only login session cookie (httpOnly, SameSite=Lax, Secure in production; every campus with that Treasury). */
export const TREASURY_LOGIN_COOKIE = 'mc_treasury_login'

/** Short-lived cookie that binds a pending Treasury login to the browser that started it (path /api/auth/treasury). */
export const TREASURY_LOGIN_PENDING_COOKIE = 'mc_treasury_login_pending'
