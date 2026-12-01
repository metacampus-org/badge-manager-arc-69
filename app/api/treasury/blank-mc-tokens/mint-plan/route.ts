import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { planBlankMints } from '@/lib/blank-mc-tokens'
import { blankMcTokenDeps, withBlankMintTxns } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/treasury/blank-mc-tokens/mint-plan — N UNSIGNED blank mC Token mints.
 * Body: { campusId, count } (count 1–20). Each is an acfg create: total 1, decimals 0, no note,
 * manager/freeze/clawback = Treasury. Stores nothing; record each ASA id afterwards.
 * Does not sign or send. TestNet only for now.
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    await assertCampusIdAccess(session, campusId, 'write access')
    return withBlankMintTxns(await planBlankMints(blankMcTokenDeps(), body))
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Mint plans are not stored.', 'POST')
}
