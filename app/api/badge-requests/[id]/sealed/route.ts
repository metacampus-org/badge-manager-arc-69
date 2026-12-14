import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, campusRequestRoute } from '@/lib/student-api'
import { getBadgeIssuanceStore } from '@/lib/storage'
import { recordSealedIssuance } from '@/lib/badge-issuance'
import { chainSealGroupReader } from '@/lib/badge-request-server'
import { requireTreasuryAuthForCampusId } from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/**
 * POST /api/badge-requests/:id/sealed — record the transaction id of the human-signed seal group.
 * Body: { txId }. The mC Token unit sent to the student is then a metaBADGE (status `sealed`).
 * When the indexer is reachable, the txId must be a confirmed group of
 * [axfer 1 mC Token from the issuer to the student with the seal note, afrz frozen].
 * A mismatch is 409. If the node is unreachable, the seal is recorded as not chain-verified,
 * with a notice. Requires a Treasury sign-in from Badge Manager iOS for the issuance's campus, for
 * every admin role (403 without it). Idempotent for the same txId, 409 for a different one. Does not sign or send.
 */
export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return campusRequestRoute(request, async (_store, session) => {
    const repo = getBadgeIssuanceStore()
    const existing = await repo.get(parseId(id))
    await assertCampusIdAccess(session, existing.campusId, 'write access')
    await requireTreasuryAuthForCampusId(request, existing.campusId)
    const body = await readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AcademicError(400, 'Request body must be a JSON object')
    }
    const o = body as Record<string, unknown>
    const extra = Object.keys(o).filter((k) => k !== 'txId')
    if (extra.length) throw new AcademicError(400, `Unknown field(s): ${extra.join(', ')}`)
    return recordSealedIssuance({ issuances: repo, readSealTx: chainSealGroupReader }, existing.id, o.txId, session.email)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted.', 'POST')
}
