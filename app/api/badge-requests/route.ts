import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { createBadgeRequest, listBadgeRequests } from '@/lib/badge-request-api'
import { badgeRequestDeps } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/badge-requests?campusId= — off-chain badge requests for this campus with the linked
 * student and any active issuance. Reads no chain and writes nothing.
 */
export async function GET(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const campusId = parseId(request.nextUrl.searchParams.get('campusId'), 'campusId')
    await assertCampusIdAccess(session, campusId)
    return listBadgeRequests(badgeRequestDeps(), campusId)
  })
}

/**
 * POST /api/badge-requests — record a badge request for a linked student (201).
 * Body: { campusId, studentRowId, walletAddress, requestHash?, courseObject?, walletVerified? }.
 * walletAddress must be the student's linked wallet; walletVerified: true records that the campus
 * verified the student's identity and wallet. Nothing is signed or sent.
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    await assertCampusIdAccess(session, campusId, 'write access')
    return createBadgeRequest(badgeRequestDeps(), body, session.email)
  }, 201)
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted.', 'GET, POST')
}
