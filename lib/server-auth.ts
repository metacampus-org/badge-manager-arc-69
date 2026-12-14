/**
 * Server-side authorization helpers for metaCAMPUS API routes
 *
 * Design principles:
 * - Never trust raw client-supplied wallet headers (`x-wallet-address`) or body wallet fields as proof of admin identity.
 * - Admin routes authenticate via signed Google OAuth tokens/cookies issued by metacampus-auth
 *   (`x-metacampus-admin-token` or `mc_admin_session`, HMAC-SHA256 with AUTH_SESSION_SECRET).
 * - Wallet-based helpers accept only cryptographically signed Bearer session tokens from /api/auth/challenge.
 */

import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'crypto'
import { algorandClient } from '@/lib/algorand-client'
import {
  verifyAdminFromRequestParts,
  type AdminSessionPayload,
} from '@/lib/admin-session-token'
import { checkTreasuryLoginValue, hasGoogleAdminToken, TREASURY_LOGIN_COOKIE } from '@/lib/treasury-login'
import { TREASURY_LOGIN_NOT_ALLOWED_MESSAGE } from '@/lib/treasury-messages'

export type AuthResult =
  | { ok: true; address: string; role: number; isSuperAdmin: boolean; email?: string }
  | { ok: false; response: NextResponse }

export type AdminSessionAuthResult =
  | { ok: true; session: AdminSessionPayload; email: string; isSuperAdmin: boolean }
  | { ok: false; response: NextResponse }

/** Server-config error when production has no AUTH_SESSION_SECRET (or STORAGE_INTERNAL_KEY). */
export const AUTH_SECRET_MISSING_MESSAGE =
  'Server configuration error: AUTH_SESSION_SECRET is not set, so wallet sign-in cannot be checked. Nothing was read or saved.'

export function authSecretMissingInProduction(): boolean {
  return process.env.NODE_ENV === 'production' && !(process.env.AUTH_SESSION_SECRET || process.env.STORAGE_INTERNAL_KEY)
}

function getSessionSecret(): string {
  const secret = process.env.AUTH_SESSION_SECRET || process.env.STORAGE_INTERNAL_KEY
  if (secret) return secret
  // Production fails closed (callers answer 503 before verifying). Dev and test keep the dev secret.
  return 'dev-only-insecure-secret-change-me'
}

/**
 * Require a valid Google OAuth admin session (signed header from metacampus-auth
 * or signed mc_admin_session cookie). Raw x-wallet-address is never accepted.
 *
 * A Treasury-only login (mc_treasury_login, lib/treasury-login.ts) is used only when the request
 * carries no Google admin token at all, and only by routes that pass allowTreasuryLogin: the campus,
 * department and course routes and the badge-request view, verify, approve, seal and release
 * routes. Everywhere else it gets 403; requireSuperAdmin always refuses it (403).
 */
export async function requireAdminSession(
  request: NextRequest,
  options: { requireSuperAdmin?: boolean; allowTreasuryLogin?: boolean } = {}
): Promise<AdminSessionAuthResult> {
  const getCookie = (name: string) => request.cookies.get(name)?.value
  const loginCookie = getCookie(TREASURY_LOGIN_COOKIE)
  if (loginCookie && !hasGoogleAdminToken(request.headers, getCookie)) {
    const login = await checkTreasuryLoginValue(loginCookie)
    if (!login.ok) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            success: false,
            error: 'Your campus Treasury sign-in is no longer valid. Sign in again.',
            reason: 'treasury_login_' + login.reason,
          },
          { status: 401 }
        ),
      }
    }
    if (options.requireSuperAdmin) {
      return { ok: false, response: NextResponse.json({ success: false, error: 'Super admin privileges required.' }, { status: 403 }) }
    }
    if (!options.allowTreasuryLogin) {
      return {
        ok: false,
        response: NextResponse.json({ success: false, error: TREASURY_LOGIN_NOT_ALLOWED_MESSAGE, treasuryLogin: true }, { status: 403 }),
      }
    }
    return { ok: true, session: login.session, email: login.session.email, isSuperAdmin: false }
  }
  const result = await verifyAdminFromRequestParts(
    request.headers,
    (name) => request.cookies.get(name)?.value
  )

  if (!result.ok) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'Admin authentication required. Sign in with an allowlisted Google account.',
          reason: result.reason,
        },
        { status: 401 }
      ),
    }
  }

  if (options.requireSuperAdmin && !result.session.isSuperAdmin) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'Super admin privileges required.',
        },
        { status: 403 }
      ),
    }
  }

  return {
    ok: true,
    session: result.session,
    email: result.session.email,
    isSuperAdmin: result.session.isSuperAdmin,
  }
}

/** Verify a Bearer token issued by /api/auth/challenge */
export function verifySessionToken(
  token: string
): { ok: true; address: string } | { ok: false } {
  if (authSecretMissingInProduction()) return { ok: false }
  try {
    const [payload, sig] = token.split('.')
    if (!payload || !sig) return { ok: false }
    const expected = createHmac('sha256', getSessionSecret()).update(payload).digest('base64url')
    const a = Buffer.from(sig)
    const b = Buffer.from(expected)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false }
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString())
    if (!data.sub || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return { ok: false }
    return { ok: true, address: data.sub as string }
  } catch {
    return { ok: false }
  }
}

/**
 * Extract a cryptographically verified wallet address from Authorization: Bearer <token>.
 * Raw x-wallet-address headers, JSON body addresses, and query params are NOT trusted.
 */
export async function extractClaimedAddress(request: NextRequest): Promise<string | null> {
  const authHeader = request.headers.get('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim()
    const verified = verifySessionToken(token)
    if (verified.ok) return verified.address
  }

  return null
}

/**
 * Require an authenticated super admin (Google OAuth session with super-admin privileges,
 * or a signed /api/auth/challenge Bearer token belonging to the on-chain super admin).
 */
export async function requireSuperAdmin(request: NextRequest): Promise<AuthResult> {
  const adminSession = await verifyAdminFromRequestParts(
    request.headers,
    (name) => request.cookies.get(name)?.value
  )
  if (adminSession.ok) {
    if (!adminSession.session.isSuperAdmin) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: 'Super admin privileges required' },
          { status: 403 }
        ),
      }
    }
    return {
      ok: true,
      address: adminSession.session.email,
      email: adminSession.session.email,
      role: 1,
      isSuperAdmin: true,
    }
  }

  const address = await extractClaimedAddress(request)
  if (!address) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error:
            'Admin authentication required. Sign in with Google via the auth portal or present a signed Bearer token.',
        },
        { status: 401 }
      ),
    }
  }

  try {
    const superAdmin = await algorandClient.getSuperAdminAddress()
    if (!superAdmin || superAdmin.toLowerCase() !== address.toLowerCase()) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: 'Super admin privileges required' },
          { status: 403 }
        ),
      }
    }

    let role = -1
    try {
      role = await algorandClient.getUserRole(address)
    } catch {
      // non-fatal
    }

    return { ok: true, address, role, isSuperAdmin: true }
  } catch (err) {
    console.error('requireSuperAdmin error:', err)
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'Failed to verify super admin status' },
        { status: 500 }
      ),
    }
  }
}

/**
 * Require university admin (Google OAuth admin session, or signed Bearer challenge token for role=1).
 */
export async function requireUniversityOrSuperAdmin(request: NextRequest): Promise<AuthResult> {
  const adminSession = await verifyAdminFromRequestParts(
    request.headers,
    (name) => request.cookies.get(name)?.value
  )
  if (adminSession.ok) {
    return {
      ok: true,
      address: adminSession.session.email,
      email: adminSession.session.email,
      role: 1,
      isSuperAdmin: adminSession.session.isSuperAdmin,
    }
  }

  const address = await extractClaimedAddress(request)
  if (!address) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error:
            'Admin authentication required. Sign in with Google via the auth portal or present a signed Bearer token.',
        },
        { status: 401 }
      ),
    }
  }

  try {
    const superAdmin = await algorandClient.getSuperAdminAddress()
    const isSuperAdmin =
      !!superAdmin && superAdmin.toLowerCase() === address.toLowerCase()

    const role = await algorandClient.getUserRole(address)

    if (!isSuperAdmin && role !== 1) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: 'University administrator or super admin privileges required' },
          { status: 403 }
        ),
      }
    }

    return { ok: true, address, role: isSuperAdmin ? 1 : role, isSuperAdmin }
  } catch (err) {
    console.error('requireUniversityOrSuperAdmin error:', err)
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'Failed to verify role' },
        { status: 500 }
      ),
    }
  }
}

/**
 * Optional stronger proof: require a signed nonce (when REQUIRE_SIGNED_CHALLENGE=true).
 * Prefer using the full flow: GET /api/auth/challenge -> sign -> POST -> Bearer token.
 */
export function requireSignedChallenge(
  request: NextRequest
): { ok: true } | { ok: false; response: NextResponse } {
  const authHeader = request.headers.get('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const verified = verifySessionToken(authHeader.slice(7).trim())
    if (verified.ok) return { ok: true }
  }

  const signature = request.headers.get('x-wallet-signature')
  const nonce = request.headers.get('x-wallet-nonce')

  const enforce = process.env.REQUIRE_SIGNED_CHALLENGE === 'true'
  if (!enforce) {
    return { ok: true }
  }

  if (!signature || !nonce) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error:
            'Signed challenge required. Call GET /api/auth/challenge, sign the message, POST for a Bearer token, or send x-wallet-signature + x-wallet-nonce.',
        },
        { status: 401 }
      ),
    }
  }

  return { ok: true }
}
