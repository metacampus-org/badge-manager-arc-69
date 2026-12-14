import { NextRequest, NextResponse } from 'next/server'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { getAuthSessionSecret } from '@/lib/admin-session-sign'
import { cookieOptions } from '@/lib/admin-google-auth'
import { requireAdminSession } from '@/lib/server-auth'
import { assertCampusIdAccess } from '@/lib/student-api'
import { getCatalogStore } from '@/lib/storage'
import { treasuryAddressForCampus } from '@/lib/treasury'
import { ServerMisconfiguredError } from '@/lib/mc-wallet-auth'
import { resolveTreasuryCallbackOrigin } from '@/lib/treasury-callback-origin'
import {
  TREASURY_LOGIN_BROWSER_PATTERN,
  TREASURY_LOGIN_NOT_CONFIGURED_MESSAGE,
  TREASURY_LOGIN_PENDING_COOKIE,
  TREASURY_LOGIN_CHOOSE_CAMPUS_MESSAGE,
  adminSessionIdFromRequest,
  beginTreasuryAuth,
  loginOwnerId,
  newLoginBrowserToken,
  shortSid,
  treasuryAuthDevLog,
} from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

/** The pending-login browser cookie lives on the Treasury auth paths only, a little longer than the 5-minute challenge. */
const TREASURY_LOGIN_PENDING_PATH = '/api/auth/treasury'
const PENDING_MAX_AGE_SEC = 10 * 60

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AcademicError) {
    return NextResponse.json({ success: false, error: error.message, ...(error.details || {}) }, { status: error.status, headers })
  }
  if (error instanceof ServerMisconfiguredError) {
    return NextResponse.json({ success: false, error: 'server_misconfigured', message: error.message }, { status: 500, headers })
  }
  console.error('treasury challenge error:', error)
  return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500, headers })
}

/**
 * POST /api/auth/treasury/challenge — start a campus Treasury sign-in with mC Badge Manager App
 * (Badge Manager iOS; treasury-auth-protocol-v1). Returns { sid, nonce, campusId, treasury,
 * expiresAt, deepLink, qr, callback }; 5 minutes, single use. The callback origin comes from
 * MC_MANAGER_CALLBACK_BASE_URL, then MC_WALLET_CALLBACK_BASE_URL, then NEXT_PUBLIC_PORTAL_URL, then
 * (development only) the LAN address; misconfigured → 500 { error: 'server_misconfigured', message }.
 * No Treasury → 409 "Treasury not configured — super admin can set it in Campuses". MainNet → 409.
 *
 * Body { campusId } (step-up): needs a Google admin session (401) with access to the campus (403);
 * bound to that Google session, the campus, its Treasury and the callback origin.
 *
 * Body { purpose: 'login', campusId } (Treasury-only login, section 7): no Google session. campusId is
 * the campus picked on the sign-in page; it is only a hint, checked against the signer at callback.
 * Bound to this browser by the httpOnly mc_treasury_login_pending cookie. Archived campus → 409.
 */
export async function POST(request: NextRequest) {
  let body: Record<string, unknown> | null = null
  let bodyError = false
  try {
    const parsed: unknown = await request.json()
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
    bodyError = body === null
  } catch {
    bodyError = true
  }
  const purpose = body?.purpose
  if (purpose === 'login') return loginChallenge(request, body as Record<string, unknown>)

  const auth = await requireAdminSession(request)
  if (!auth.ok) return auth.response
  try {
    if (bodyError) throw new AcademicError(400, 'Request body must be valid JSON')
    if (purpose !== undefined && purpose !== 'step-up') throw new AcademicError(400, "purpose must be 'login' or left out")
    const campusId = parseId(body?.campusId, 'campusId')
    await assertCampusIdAccess(auth.session, campusId, 'write access')
    const adminSessionId = adminSessionIdFromRequest(request)
    if (!adminSessionId) throw new AcademicError(401, 'Unauthorized')
    const campus = await getCatalogStore().getCampus(campusId)
    const { origin, source } = resolveTreasuryCallbackOrigin()
    const challenge = await beginTreasuryAuth({ campus, adminSessionId, origin })
    treasuryAuthDevLog(`sign-in ${shortSid(challenge.sid)} started for campus ${campusId}; callback ${challenge.callback} (from ${source})`)
    return NextResponse.json({ success: true, ...challenge }, { headers })
  } catch (error) {
    return errorResponse(error)
  }
}

async function loginChallenge(request: NextRequest, body: Record<string, unknown>): Promise<NextResponse> {
  try {
    if (!getAuthSessionSecret()) throw new AcademicError(503, TREASURY_LOGIN_NOT_CONFIGURED_MESSAGE)
    if (body.campusId === undefined || body.campusId === null || body.campusId === '') {
      throw new AcademicError(400, 'Choose your campus first.')
    }
    // L3: unknown, archived and no-Treasury campuses get the same 404, so the public picker cannot be
    // probed for campuses it does not list.
    const notListed = new AcademicError(404, TREASURY_LOGIN_CHOOSE_CAMPUS_MESSAGE)
    let campus
    try {
      campus = await getCatalogStore().getCampus(parseId(body.campusId, 'campusId'))
    } catch (error) {
      if (error instanceof AcademicError && (error.status === 404 || error.status === 400)) throw notListed
      throw error
    }
    if (campus.archivedAt || !treasuryAddressForCampus(campus)) throw notListed
    const { origin, source } = resolveTreasuryCallbackOrigin()
    const existing = request.cookies.get(TREASURY_LOGIN_PENDING_COOKIE)?.value
    const browserToken = existing && TREASURY_LOGIN_BROWSER_PATTERN.test(existing) ? existing : newLoginBrowserToken()
    const owner = loginOwnerId(browserToken) as string
    const challenge = await beginTreasuryAuth({ campus, adminSessionId: owner, origin, purpose: 'login' })
    treasuryAuthDevLog(`login ${shortSid(challenge.sid)} started (campus picked: ${campus.id}); callback ${challenge.callback} (from ${source})`)
    const res = NextResponse.json({ success: true, purpose: 'login', ...challenge }, { headers })
    res.cookies.set(TREASURY_LOGIN_PENDING_COOKIE, browserToken, cookieOptions(TREASURY_LOGIN_PENDING_PATH, PENDING_MAX_AGE_SEC))
    return res
  } catch (error) {
    return errorResponse(error)
  }
}

export async function GET() {
  return NextResponse.json({ success: false, error: 'Method not allowed' }, { status: 405, headers: { ...headers, Allow: 'POST' } })
}
