import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { getBadgeIssuanceStore } from '@/lib/storage'
import { withUnsignedTxns } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/**
 * POST /api/badge-requests/:id/mint — record the ASA id of the human-signed mint.
 * Body: { asaId }. Returns the UNSIGNED delivery group, in order:
 * [axfer issuer→student 1, afrz freeze student, acfg clear freeze + manager]. Does not sign or send.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return studentRoute(request, async (_store, session) => {
    const repo = getBadgeIssuanceStore()
    const existing = repo.get(parseId(id))
    assertCampusIdAccess(session, existing.campusId, 'write access')
    const body = await readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AcademicError(400, 'Request body must be a JSON object')
    }
    const o = body as Record<string, unknown>
    const extra = Object.keys(o).filter((k) => k !== 'asaId')
    if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
    return withUnsignedTxns(repo.recordMint(existing.id, o.asaId, session.email))
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Badges cannot be deleted or revoked.', 'POST')
}
