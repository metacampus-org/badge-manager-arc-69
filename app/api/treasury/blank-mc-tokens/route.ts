import { NextRequest } from 'next/server'
import { optionalQueryId, readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { getBlankMcTokenStore } from '@/lib/storage'
import { poolSummary, recordBlankMcToken } from '@/lib/blank-mc-tokens'
import { blankMcTokenDeps } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/treasury/blank-mc-tokens?campusId= — the blank mC Token pool for a campus, with counts. */
export async function GET(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const raw = optionalQueryId(request, 'campusId')
    if (!raw) throw new AcademicError(400, 'campusId is required')
    const campusId = parseId(raw, 'campusId')
    await assertCampusIdAccess(session, campusId)
    const tokens = await getBlankMcTokenStore().list(campusId)
    return { campusId, summary: poolSummary(tokens), tokens }
  })
}

/**
 * POST /api/treasury/blank-mc-tokens — record a blank mC Token the Treasury minted.
 * Body: { campusId, asaId }. Bookkeeping only (like seeds): nothing is signed or sent.
 * When algod is reachable the ASA is checked read-only: total 1, decimals 0, creator, manager,
 * freeze and clawback = Treasury, Treasury holds it, no note yet. TestNet only for now: MainNet
 * algod params (genesis id or hash) → 409, algod params unreachable → 503; nothing is stored then.
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    await assertCampusIdAccess(session, campusId, 'write access')
    return recordBlankMcToken(blankMcTokenDeps(), body, session.email)
  }, 201)
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Blank mC Tokens cannot be deleted.', 'GET, POST')
}
