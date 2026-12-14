import { NextRequest, NextResponse } from 'next/server'
import { ADMIN_COOKIE_NAME, clearCookie, cookieOptions } from '@/lib/admin-google-auth'
import { requireAdminSession } from '@/lib/server-auth'
import { getTreasuryAuthStore } from '@/lib/storage'
import {
  TREASURY_AUTH_COOKIE,
  TREASURY_LOGIN_PENDING_COOKIE,
  TREASURY_SID_PATTERN,
  adminSessionIdFromRequest,
  pollTreasuryAuth,
  pollTreasuryLogin,
  setTreasuryAuthCookie,
  shortSid,
  treasuryAuthDevLog,
} from '@/lib/treasury-auth'
import { TREASURY_LOGIN_COOKIE, TREASURY_LOGIN_TTL_SEC } from '@/lib/treasury-login-token'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }
const PENDING_PATH = '/api/auth/treasury'

/**
 * GET /api/auth/treasury/status?sid= — the browser polls (treasury-auth-protocol-v1 sections 5 and 7).
 *
 * Step-up sign-in: the same Google admin session that started it. { status: 'pending' | 'verified' |
 * 'expired' }; on 'verified' it sets the httpOnly mc_treasury_auth cookie (15 minutes, bound to this
 * Google session, the campus and its Treasury) once and ends the sign-in request.
 *
 * Treasury-only login: the browser holding the mc_treasury_login_pending cookie that started it (no
 * Google session). { status: 'pending' | 'verified' | 'failed' | 'expired' }. On 'verified' it sets the
 * httpOnly mc_treasury_login cookie (one hour, every campus with that Treasury) and clears mc_admin_session and
 * mc_treasury_auth on this browser; 'failed' carries the reason, e.g. "This wallet isn't the Treasury
 * for any campus." (no session is created).
 */
export async function GET(request: NextRequest) {
  const sid = request.nextUrl.searchParams.get('sid') || ''
  try {
    const row = TREASURY_SID_PATTERN.test(sid) ? await getTreasuryAuthStore().get(sid) : null
    if (row?.purpose === 'login') return loginStatus(request, sid)
  } catch (error) {
    console.error('treasury status error:', error)
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500, headers })
  }

  const auth = await requireAdminSession(request)
  if (!auth.ok) return auth.response
  try {
    const result = await pollTreasuryAuth(sid, adminSessionIdFromRequest(request))
    if (result.status === 'unknown') {
      return NextResponse.json({ success: false, error: 'Unknown Treasury sign-in request' }, { status: 404, headers })
    }
    if (result.status === 'verified') {
      treasuryAuthDevLog(`sign-in ${shortSid(sid)} collected for campus ${result.campusId}`)
      const res = NextResponse.json(
        { success: true, status: 'verified', campusId: result.campusId, treasury: result.treasury, expiresAt: result.cookieExp * 1000 },
        { headers }
      )
      setTreasuryAuthCookie(res, result.cookie)
      return res
    }
    return NextResponse.json({ success: true, ...result }, { headers })
  } catch (error) {
    console.error('treasury status error:', error)
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500, headers })
  }
}

async function loginStatus(request: NextRequest, sid: string): Promise<NextResponse> {
  const result = await pollTreasuryLogin(sid, request.cookies.get(TREASURY_LOGIN_PENDING_COOKIE)?.value)
  if (result.status === 'unknown') {
    return NextResponse.json({ success: false, error: 'Unknown Treasury sign-in request' }, { status: 404, headers })
  }
  if (result.status === 'failed') {
    treasuryAuthDevLog(`login ${shortSid(sid)} refused: ${result.error}`)
    const res = NextResponse.json({ success: true, purpose: 'login', status: 'failed', error: result.error }, { headers })
    clearCookie(res, TREASURY_LOGIN_PENDING_COOKIE, PENDING_PATH)
    return res
  }
  if (result.status === 'verified') {
    treasuryAuthDevLog(`login ${shortSid(sid)} collected for campus ${result.campusId}`)
    const res = NextResponse.json(
      {
        success: true,
        purpose: 'login',
        status: 'verified',
        campusId: result.campusId,
        campusName: result.campusName,
        treasury: result.treasury,
        expiresAt: result.cookieExp * 1000,
      },
      { headers }
    )
    res.cookies.set(TREASURY_LOGIN_COOKIE, result.cookie, cookieOptions('/', TREASURY_LOGIN_TTL_SEC))
    // One kind of session per browser: a Google token would take precedence over this login.
    clearCookie(res, ADMIN_COOKIE_NAME, '/')
    clearCookie(res, TREASURY_AUTH_COOKIE, '/')
    clearCookie(res, TREASURY_LOGIN_PENDING_COOKIE, PENDING_PATH)
    return res
  }
  return NextResponse.json({ success: true, purpose: 'login', ...result }, { headers })
}
