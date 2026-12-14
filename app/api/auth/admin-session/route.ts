import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminFromRequestParts } from '@/lib/admin-session-token'
import { checkTreasuryLoginValue, hasGoogleAdminToken, TREASURY_LOGIN_COOKIE } from '@/lib/treasury-login'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/auth/admin-session
 * Returns the current admin session (if valid) without exposing secrets: the Google OAuth admin
 * session, or, when the request has no Google token, a Treasury-only login (provider 'treasury',
 * role 'campus_treasury', every campus with that Treasury).
 */
export async function GET(request: NextRequest) {
  const getCookie = (name: string) => request.cookies.get(name)?.value
  const loginCookie = getCookie(TREASURY_LOGIN_COOKIE)
  if (loginCookie && !hasGoogleAdminToken(request.headers, getCookie)) {
    const login = await checkTreasuryLoginValue(loginCookie)
    if (!login.ok) return NextResponse.json({ authenticated: false, reason: 'treasury_login_' + login.reason })
    return NextResponse.json({
      authenticated: true,
      email: null,
      name: login.session.name,
      role: 'campus_treasury',
      isSuperAdmin: false,
      campusScopes: login.campuses.map((c) => String(c.id)),
      provider: 'treasury',
      campusId: login.campus.id,
      campusName: login.campuses.map((c) => c.name).join(', '),
      campuses: login.campuses.map((c) => ({ id: c.id, name: c.name, code: c.code })),
      treasury: login.payload.treasury,
      expiresAt: login.payload.exp * 1000,
    })
  }
  const result = await verifyAdminFromRequestParts(request.headers, getCookie)
  if (!result.ok) {
    return NextResponse.json({
      authenticated: false,
      reason: result.reason,
    })
  }
  return NextResponse.json({
    authenticated: true,
    email: result.session.email,
    name: result.session.name || result.session.email,
    role: result.session.role,
    isSuperAdmin: result.session.isSuperAdmin,
    campusScopes: result.session.campusScopes,
    provider: result.session.provider,
  })
}
