import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { approveBadgeRequest } from '@/lib/badge-request-api'
import { badgeRequestDeps, withUnsignedTxns } from '@/lib/badge-request-server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/badge-requests/approve — approve an on-chain badge request.
 * Body: { campusId, requestHash, courseId, term, slo?, courseObject? }.
 * Stores the ARC-69 note and returns the UNSIGNED mint (acfg create, freeze = issuer, no clawback).
 * Does not sign or send. One approval per request per campus.
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (_store, session) => {
    const body = await readJson(request)
    const campusId = parseId((body as Record<string, unknown> | null)?.campusId, 'campusId')
    assertCampusIdAccess(session, campusId, 'write access')
    const record = await approveBadgeRequest(badgeRequestDeps(), body, session.email)
    return withUnsignedTxns(record)
  }, 201)
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Approvals cannot be deleted.', 'POST')
}
