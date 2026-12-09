import { NextRequest, NextResponse } from 'next/server'
import { AcademicError } from '@/lib/academic-structure'
import { getBadgeIssuanceStore, getBadgeRequestStore, getCatalogStore, getStudentStore } from '@/lib/storage'
import { getConfiguredNetwork } from '@/lib/algorand-network'
import { MC_TOKEN_ASA_ID } from '@/lib/badge-issuance'
import { chainStudentOptInReader } from '@/lib/badge-request-server'
import {
  fileStudentBadgeRequest,
  getStudentBadgeRequests,
  type StudentBadgeRequestDeps,
} from '@/lib/student-badge-request-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Student portal (no sign-in). Requests are off-chain rows in badge_requests, the same rows the
 * University Admin queue reads. A student-filed request is always unverified.
 *
 * GET /api/student/badge-requests?walletAddress= — the wallet's requests with their stage, the
 * campuses where the wallet is linked, and whether it has opted in to mC Token (null if unknown).
 * POST /api/student/badge-requests — body { walletAddress, campusId? }; files one request (201).
 */
function deps(): StudentBadgeRequestDeps {
  return {
    catalog: getCatalogStore(),
    students: getStudentStore(),
    requests: getBadgeRequestStore(),
    issuances: getBadgeIssuanceStore(),
    network: getConfiguredNetwork() || 'testnet',
    readOptIn: (wallet, assetId) => chainStudentOptInReader(wallet, assetId),
    mcTokenAsaId: MC_TOKEN_ASA_ID,
  }
}

function fail(error: unknown): NextResponse {
  if (error instanceof AcademicError) {
    return NextResponse.json({ success: false, error: error.message, ...(error.details || {}) }, { status: error.status })
  }
  console.error('[student-badge-requests] unexpected error:', error)
  return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 })
}

export async function GET(request: NextRequest) {
  try {
    const data = await getStudentBadgeRequests(deps(), request.nextUrl.searchParams.get('walletAddress'))
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    return fail(e)
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    const data = await fileStudentBadgeRequest(deps(), body)
    return NextResponse.json({ success: true, data }, { status: 201 })
  } catch (e) {
    return fail(e)
  }
}
