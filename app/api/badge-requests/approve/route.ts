import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { approveBadgeRequest } from '@/lib/badge-request-api'
import { badgeRequestDeps, withUnsignedTxns } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/badge-requests/approve — approve a campus-verified off-chain badge request.
 * Body: { campusId, requestHash, courseId, term, sessionAsa, slo?, courseObject? }.
 * Checks read-only that the student wallet has opted in to mC Token (409 if not) and that the
 * Treasury holds at least 1 unit, then returns the UNSIGNED seal group, in order:
 * [0] axfer 1 mC Token to the student with the seal note (a clawback-authority transfer when the
 * student's holding is already frozen), [1] afrz the student's holding. Does not sign or send.
 * One approval per request per campus. TestNet only: MainNet algod params (genesis id or hash)
 * → 409 and nothing is stored; algod unreachable → 503.
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    await assertCampusIdAccess(session, campusId, 'write access')
    // approveBadgeRequest checks algod params for MainNet before persisting; reuse the same params.
    const deps = badgeRequestDeps()
    const record = await approveBadgeRequest(deps, body, session.email)
    return withUnsignedTxns(record, deps.fetchParams)
  }, 201)
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Approvals cannot be deleted.', 'POST')
}
