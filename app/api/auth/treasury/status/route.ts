import { NextRequest, NextResponse } from 'next/server'
import { requireAdminSession } from '@/lib/server-auth'
import {
  adminSessionIdFromRequest,
  pollTreasuryAuth,
  setTreasuryAuthCookie,
  shortSid,
  treasuryAuthDevLog,
} from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

/**
 * GET /api/auth/treasury/status?sid= — the browser polls with the same Google admin session that
 * started the sign-in (treasury-auth-protocol-v1 section 5). { status: 'pending' | 'verified' |
 * 'expired' }. On 'verified' it sets the httpOnly mc_treasury_auth cookie (15 minutes, bound to this
 * Google session, the campus and its Treasury) once and ends the sign-in request.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdminSession(request)
  if (!auth.ok) return auth.response
  try {
    const sid = request.nextUrl.searchParams.get('sid') || ''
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
