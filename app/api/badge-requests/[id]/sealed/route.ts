import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { getBadgeIssuanceStore } from '@/lib/storage'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/**
 * POST /api/badge-requests/:id/sealed — record the transaction id of the human-signed seal group.
 * Body: { txId }. The reserved blank mC Token becomes a metaBADGE (status `sealed`).
 * Records only; it does not sign or send. Idempotent for the same txId, 409 for a different one.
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
    const extra = Object.keys(o).filter((k) => k !== 'txId')
    if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
    return repo.recordSealed(existing.id, o.txId, session.email)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'metaBADGEs cannot be deleted or revoked.', 'POST')
}
