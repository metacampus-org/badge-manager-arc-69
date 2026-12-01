import { NextRequest, NextResponse } from 'next/server'
import { requireAdminSession } from '@/lib/server-auth'
import { getBadgeAppId } from '@/lib/app-ids'
import { readChainBadgeRequests } from '@/lib/badge-chain-reader'
import { getStudentStore } from '@/lib/storage'
import { isStudentIdVerifyEnabled, walletLinkedToActiveStudent } from '@/lib/student-id-verify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/badge-requests/chain — badge requests read from the badge app
 * on chain (algod global state + indexer). Read-only: no transactions, no
 * storage writes. Admin session required (also gated by middleware.ts and the
 * metacampus-auth proxy for /api/admin/*). Always 200 with notices when the
 * chain can't be read, so the Badge Manager page never breaks.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdminSession(request)
  if (!auth.ok) return auth.response

  let appId: number | null = null
  const notices: string[] = []
  try {
    appId = getBadgeAppId() ?? null
  } catch (error) {
    notices.push(`On-chain badge requests are not shown: ${error instanceof Error ? error.message : String(error)}`)
  }

  const result = appId
    ? await readChainBadgeRequests(appId)
    : notices.length
      ? { appId: null, requests: [], notices }
      : await readChainBadgeRequests(null)

  const noticesOut = [...notices, ...((result.notices || []).filter((n) => !notices.includes(n)))]
  const studentIdVerify = isStudentIdVerifyEnabled()
  let requests = result.requests
  let hiddenUnlinked = 0
  if (studentIdVerify) {
    const store = getStudentStore()
    const kept = []
    for (const req of requests) {
      const sender = (req as { sender?: string }).sender
      if (await walletLinkedToActiveStudent(store, sender)) kept.push(req)
      else hiddenUnlinked += 1
    }
    requests = kept
    if (hiddenUnlinked > 0) {
      noticesOut.push(
        `Student ID verification is on: ${hiddenUnlinked} request(s) hidden because the sender wallet is not linked to an active student. This is a filter only; nothing on chain was changed.`
      )
    }
  }

  return NextResponse.json(
    { success: true, ...result, requests, notices: noticesOut, studentIdVerify, hiddenUnlinked },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
