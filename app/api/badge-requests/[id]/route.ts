import { NextRequest } from 'next/server'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { getBadgeIssuanceStore } from '@/lib/storage'
import { withUnsignedTxns } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/** GET /api/badge-requests/:id — one issuance with a fresh unsigned seal group while it is `seal_queued`. */
export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return studentRoute(request, async (_store, session) => {
    const record = await getBadgeIssuanceStore().get(parseId(id))
    await assertCampusIdAccess(session, record.campusId)
    return withUnsignedTxns(record)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting or revoking a badge is not permitted.', 'GET')
}
