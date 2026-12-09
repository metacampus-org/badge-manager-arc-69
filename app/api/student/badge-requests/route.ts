import { NextRequest, NextResponse } from 'next/server'
import { authSecretMissingInProduction, extractClaimedAddress, AUTH_SECRET_MISSING_MESSAGE } from '@/lib/server-auth'
import { WALLET_PROOF_REQUIRED_MESSAGE, WALLET_PROOF_MISMATCH_MESSAGE } from '@/lib/student-request-messages'
import { AcademicError } from '@/lib/academic-structure'
import { getBadgeIssuanceStore, getBadgeRequestStore, getCatalogStore, getStudentStore } from '@/lib/storage'
import { getConfiguredNetwork } from '@/lib/algorand-network'
import { MC_TOKEN_ASA_ID } from '@/lib/badge-issuance'
import { badgeRequestDeps, chainStudentOptInReader } from '@/lib/badge-request-server'
import { rateLimit, trustedClientIp } from '@/lib/rate-limit'
import {
  fileStudentBadgeRequest,
  getStudentBadgeRequests,
  type StudentBadgeRequestDeps,
} from '@/lib/student-badge-request-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Student portal. Both GET and POST need proof that the caller controls the wallet: a Bearer
 * token from the wallet sign-in (mC Wallet) or from the signed challenge (/api/auth/challenge).
 * Missing or invalid proof is 401; proof for a different wallet is 403. Requests are off-chain rows in badge_requests, the same rows the
 * University Admin queue reads. A student-filed request is always unverified.
 *
 * GET /api/student/badge-requests?walletAddress= — the wallet's requests with their stage, the
 * campuses where the wallet is linked, and whether it has opted in to mC Token (null if unknown).
 * POST /api/student/badge-requests — body { walletAddress, campusId? }; files one request (201).
 */

/** Cheap per-wallet and per-IP limits for this route, on top of the general /api limiter in middleware. */
const STUDENT_WALLET_LIMIT = 10
const STUDENT_IP_LIMIT = 30
const STUDENT_LIMIT_WINDOW_MS = 60_000

function studentRateLimited(request: NextRequest, wallet: string | null, method: 'get' | 'post'): NextResponse | null {
  const ip = trustedClientIp(request)
  const ipOk = rateLimit(`student-badge-requests:${method}:ip:${ip}`, STUDENT_IP_LIMIT, STUDENT_LIMIT_WINDOW_MS).allowed
  const walletOk =
    !wallet ||
    rateLimit(`student-badge-requests:${method}:wallet:${wallet.trim()}`, STUDENT_WALLET_LIMIT, STUDENT_LIMIT_WINDOW_MS)
      .allowed
  if (ipOk && walletOk) return null
  return NextResponse.json(
    { success: false, error: 'Too many requests. Wait a minute and try again.' },
    { status: 429, headers: { 'Retry-After': '60' } }
  )
}

async function requireWalletProof(request: NextRequest, wallet: string | null): Promise<NextResponse | null> {
  if (authSecretMissingInProduction()) {
    return NextResponse.json({ success: false, error: AUTH_SECRET_MISSING_MESSAGE }, { status: 503 })
  }
  const proven = await extractClaimedAddress(request)
  if (!proven) return NextResponse.json({ success: false, error: WALLET_PROOF_REQUIRED_MESSAGE }, { status: 401 })
  if (!wallet || proven !== wallet.trim()) {
    return NextResponse.json({ success: false, error: WALLET_PROOF_MISMATCH_MESSAGE }, { status: 403 })
  }
  return null
}

function deps(): StudentBadgeRequestDeps {
  return {
    catalog: getCatalogStore(),
    students: getStudentStore(),
    requests: getBadgeRequestStore(),
    issuances: getBadgeIssuanceStore(),
    network: getConfiguredNetwork() || 'testnet',
    readOptIn: (wallet, assetId) => chainStudentOptInReader(wallet, assetId),
    fetchParams: badgeRequestDeps().fetchParams,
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
    const wallet = request.nextUrl.searchParams.get('walletAddress')
    const denied = await requireWalletProof(request, wallet)
    if (denied) return denied
    const limited = studentRateLimited(request, wallet, 'get')
    if (limited) return limited
    const data = await getStudentBadgeRequests(deps(), wallet)
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    return fail(e)
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    const wallet = body && typeof body === 'object' && typeof (body as Record<string, unknown>).walletAddress === 'string'
      ? ((body as Record<string, unknown>).walletAddress as string)
      : null
    const denied = await requireWalletProof(request, wallet)
    if (denied) return denied
    const limited = studentRateLimited(request, wallet, 'post')
    if (limited) return limited
    const data = await fileStudentBadgeRequest(deps(), body)
    return NextResponse.json({ success: true, data }, { status: 201 })
  } catch (e) {
    return fail(e)
  }
}
