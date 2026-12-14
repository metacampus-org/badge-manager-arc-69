import { NextRequest } from 'next/server'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, campusRequestRoute } from '@/lib/student-api'
import { getBadgeIssuanceStore } from '@/lib/storage'
import { withUnsignedTxns } from '@/lib/badge-request-server'
import { treasuryAuthStateForCampusId } from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/**
 * GET /api/badge-requests/:id — one issuance. While it is seal_queued, includes a fresh unsigned
 * seal group only with a Treasury sign-in for its campus; otherwise unsignedTxns is null with
 * treasuryAuthRequired: true and the sign-in prompt as the notice. Viewing needs only Google.
 */
export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return campusRequestRoute(request, async (_store, session) => {
    const record = await getBadgeIssuanceStore().get(parseId(id))
    await assertCampusIdAccess(session, record.campusId)
    if (record.status === 'seal_queued') {
      const auth = await treasuryAuthStateForCampusId(request, record.campusId)
      if (!auth.authorized) {
        return { ...record, unsignedTxns: null, treasuryAuthRequired: true, notice: auth.message }
      }
    }
    return withUnsignedTxns(record)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted.', 'GET')
}
