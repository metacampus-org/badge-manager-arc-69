import { NextRequest } from 'next/server'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, campusRequestRoute } from '@/lib/student-api'
import { getBadgeIssuanceStore } from '@/lib/storage'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/**
 * POST /api/badge-requests/:id/release — set aside a seal group that was never signed.
 * Only a `seal_queued` issuance can be released. The issuance row is kept as `released`
 * (never deleted) so the same request can be approved again. A sealed metaBADGE cannot be
 * released (409). Does not sign or send. Blocked in DEMO_READ_ONLY.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return campusRequestRoute(request, async (_store, session) => {
    const repo = getBadgeIssuanceStore()
    const existing = await repo.get(parseId(id))
    await assertCampusIdAccess(session, existing.campusId, 'write access')
    return repo.release(existing.id, session.email)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted.', 'POST')
}
