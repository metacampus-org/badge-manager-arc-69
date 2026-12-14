import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, campusRequestRoute } from '@/lib/student-api'
import { verifyBadgeRequestWallet } from '@/lib/badge-request-api'
import { badgeRequestDeps } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/badge-requests/verify — record that the campus verified the student's identity and
 * that the request's wallet is theirs (walletVerifiedAt / verifiedBy). Body: { campusId, requestHash }.
 * The wallet must still be the one linked to the active student. Idempotent. Nothing is signed or sent.
 */
export async function POST(request: NextRequest) {
  return campusRequestRoute(request, async (_store, session) => {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    await assertCampusIdAccess(session, campusId, 'write access')
    return verifyBadgeRequestWallet(badgeRequestDeps(), body, session.email)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted.', 'POST')
}
