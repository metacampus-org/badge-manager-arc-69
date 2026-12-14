import { NextRequest, NextResponse } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { requireAdminSession } from '@/lib/server-auth'
import { assertCampusIdAccess } from '@/lib/student-api'
import { getCatalogStore } from '@/lib/storage'
import { callbackBaseUrlSource, resolveCallbackBaseUrl, ServerMisconfiguredError } from '@/lib/mc-wallet-auth'
import { adminSessionIdFromRequest, beginTreasuryAuth, shortSid, treasuryAuthDevLog } from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

/**
 * POST /api/auth/treasury/challenge { campusId } — start a campus Treasury sign-in with Badge
 * Manager iOS (treasury-auth-protocol-v1 section 1). Needs a Google admin session (401) with access
 * to the campus (403). Returns { sid, nonce, campusId, treasury, expiresAt, deepLink, qr }; the
 * session lasts 5 minutes, is single use and is bound to this Google session, the campus, its
 * Treasury address and the callback origin (MC_WALLET_CALLBACK_BASE_URL / NEXT_PUBLIC_PORTAL_URL).
 * No Treasury → 409 "Treasury not configured — super admin can set it in Campuses". MainNet → 409.
 */
export async function POST(request: NextRequest) {
  const auth = await requireAdminSession(request)
  if (!auth.ok) return auth.response
  try {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    await assertCampusIdAccess(auth.session, campusId, 'write access')
    const adminSessionId = adminSessionIdFromRequest(request)
    if (!adminSessionId) throw new AcademicError(401, 'Unauthorized')
    const campus = await getCatalogStore().getCampus(campusId)
    const origin = resolveCallbackBaseUrl()
    const challenge = await beginTreasuryAuth({ campus, adminSessionId, origin })
    treasuryAuthDevLog(
      `sign-in ${shortSid(challenge.sid)} started for campus ${campusId}; callback ${challenge.callback} (from ${callbackBaseUrlSource()})`
    )
    return NextResponse.json({ success: true, ...challenge }, { headers })
  } catch (error) {
    if (error instanceof AcademicError) {
      return NextResponse.json({ success: false, error: error.message, ...(error.details || {}) }, { status: error.status, headers })
    }
    if (error instanceof ServerMisconfiguredError) {
      return NextResponse.json({ success: false, error: 'server_misconfigured', message: error.message }, { status: 500, headers })
    }
    console.error('treasury challenge error:', error)
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500, headers })
  }
}

export async function GET() {
  return NextResponse.json({ success: false, error: 'Method not allowed' }, { status: 405, headers: { ...headers, Allow: 'POST' } })
}
