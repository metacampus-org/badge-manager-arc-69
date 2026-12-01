import { NextRequest } from 'next/server'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { listBadgeRequests } from '@/lib/badge-request-api'
import { badgeRequestDeps } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/badge-requests?campusId= — on-chain badge requests with the linked student (this campus)
 * and any approval already queued. With STUDENT_ID_VERIFY=true, unlinked requesters are hidden.
 */
export async function GET(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const campusId = parseId(request.nextUrl.searchParams.get('campusId'), 'campusId')
    await assertCampusIdAccess(session, campusId)
    return listBadgeRequests(badgeRequestDeps(), campusId)
  })
}

export async function POST(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Approve with POST /api/badge-requests/approve.', 'GET')
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Badge requests and badges cannot be deleted.', 'GET')
}
