/**
 * Unit checks for the /university-admin dashboard wiring (lib/issuance-client.ts):
 * the dashboard calls the approve / seal / release APIs, not the old local-storage flow,
 * and 409 / 503 errors read clearly. No server, no network, nothing signed or sent.
 *
 *   node --import tsx scripts/admin/check-dashboard-wiring.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  GENERIC_ERROR_MESSAGE,
  IssuanceApiError,
  STAGE_LABEL,
  approveBody,
  canApprove,
  createRequestBody,
  describeIssuanceError,
  issuanceClient,
  issuanceUrls,
  loraUrl,
  parseAsaId,
  parseSloLines,
  queueStats,
  requestStage,
  type BadgeRequestRow,
} from '../../lib/issuance-client'
import { MAINNET_BLOCKED_MESSAGE, NETWORK_UNCONFIRMED_MESSAGE } from '../../lib/issuance-network'
import { alreadyApprovedMessage } from '../../lib/badge-issuance'
import {
  STUDENT_STAGE_LABEL,
  canFileStudentRequest,
  fileStudentBadgeRequest,
  loadStudentBadgeRequests,
  optInHint,
  type StudentRequestStage,
  type StudentRequestsView,
} from '../../lib/student-request-client'

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

type Call = { url: string; init?: RequestInit }
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
function fakeFetch(status: number, body: unknown, calls: Call[]) {
  return async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }
}
async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p
    return null
  } catch (e) {
    return e
  }
}

async function main() {
  const ROOT = join(__dirname, '..', '..')
  const page = readFileSync(join(ROOT, 'app', 'university-admin', 'page.tsx'), 'utf8')

  // --- The dashboard uses the issuance APIs, not the old flow -----------------------
  ok(page.includes('@/lib/issuance-client') && page.includes('issuanceClient.approve(') && page.includes('issuanceClient.sealed(') && page.includes('issuanceClient.release(') && page.includes('issuanceClient.list('), 'dashboard calls list, approve, sealed and release through lib/issuance-client')
  ok(!/badgeService|badge-service|approveBadgeRequest|getBadgeQueue|isApprovedLocallyOnly|create_meta_badge|fileStorageService/.test(page), 'dashboard no longer calls the old local-storage approve flow or merged queue')
  ok(!/blank badge token/i.test(page) && !/\bclasses\b/i.test(page) && page.includes('session_asa'), 'dashboard wording: no "blank badge token", no "classes", uses session_asa')
  ok(!/Showing local requests only/.test(page), 'dashboard has no "Showing local requests only" text')
  ok(/metaBADGE/.test(page) && /metaBADGES/.test(page) && !/blank mC Token/i.test(page) && !/mint/i.test(page.replace(/\/\/.*$/gm, '')), 'dashboard says metaBADGE only after the seal (brand spelling metaBADGES); no blank mC Token, no minting')
  ok(/\[0\] axfer of 1 mC Token to the student with the seal note, \[1\] afrz of the student holding/.test(page), 'dashboard explains the seal group order [axfer, afrz]')
  ok(!/\bacfg\b/.test(page.split('\n').filter((l) => !/legacy|Legacy|earlier seal group/.test(l)).join('\n')), 'dashboard has no acfg step outside the legacy-row notice')
  ok(page.includes('issuanceClient.createRequest(') && page.includes('issuanceClient.verify('), 'dashboard records requests and wallet verification through lib/issuance-client')
  ok(!/signTransaction|signTxn|sendRawTransaction|\.send\(|peraWallet|deflyWallet|mnemonic/i.test(page), 'dashboard never signs or sends a transaction')

  // --- User-visible wording: plain "Deleting is not permitted.", no take-back wording ----------
  const routeId = readFileSync(join(ROOT, 'app', 'api', 'badge-requests', '[id]', 'route.ts'), 'utf8')
  const routeSealed = readFileSync(join(ROOT, 'app', 'api', 'badge-requests', '[id]', 'sealed', 'route.ts'), 'utf8')
  const routeRelease = readFileSync(join(ROOT, 'app', 'api', 'badge-requests', '[id]', 'release', 'route.ts'), 'utf8')
  const clientSrc = readFileSync(join(ROOT, 'lib', 'issuance-client.ts'), 'utf8')
  ok(routeId.includes("'Deleting is not permitted.'") && routeSealed.includes("'Deleting is not permitted.'"), 'the [id] and sealed DELETE routes say "Deleting is not permitted."')
  ok(page.includes('Deleting is not permitted.'), 'the dashboard says "Deleting is not permitted."')
  const takeBackWords = new RegExp(['re', 'vok|re', 'vocab'].join(''), 'i')
  ok(![page, clientSrc, routeId, routeSealed, routeRelease].some((t) => t.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).some((l) => takeBackWords.test(l))), 'no take-back wording in user-visible text (dashboard, client, badge-request routes)')

  // --- Unexpected errors never show their raw message ------------------------------
  const rawErr = describeIssuanceError(new Error('connect ECONNREFUSED 192.0.2.10:8080 secret=abc'))
  ok(rawErr.status === null && rawErr.message === GENERIC_ERROR_MESSAGE && rawErr.message === 'Something went wrong. Try again.' && !/ECONNREFUSED|192\.0\.2\.10|secret/.test(rawErr.title + rawErr.message), 'a non-API Error shows the generic message, never its raw text')
  const rawStr = describeIssuanceError('boom: postgres://user:pw@host/db')
  ok(rawStr.message === GENERIC_ERROR_MESSAGE && !/postgres|pw@/.test(rawStr.message), 'a thrown string shows the generic message too')

  // --- URLs and request bodies -------------------------------------------------------
  ok(issuanceUrls.list(3) === '/api/badge-requests?campusId=3' && issuanceUrls.approve === '/api/badge-requests/approve', 'list and approve URLs')
  ok(issuanceUrls.create === '/api/badge-requests' && issuanceUrls.verify === '/api/badge-requests/verify', 'create and verify URLs')
  const cbody = JSON.parse(createRequestBody({ campusId: 1, studentRowId: 4, walletAddress: ' W ', walletVerified: true }))
  ok(JSON.stringify(Object.keys(cbody).sort()) === JSON.stringify(['campusId', 'studentRowId', 'walletAddress', 'walletVerified']) && cbody.walletAddress === 'W' && cbody.walletVerified === true, 'create body has campusId, studentRowId, walletAddress (trimmed), walletVerified')
  ok(issuanceUrls.get(7) === '/api/badge-requests/7' && issuanceUrls.sealed(7) === '/api/badge-requests/7/sealed' && issuanceUrls.release(7) === '/api/badge-requests/7/release', 'get, sealed and release URLs')
  const body = JSON.parse(approveBody({ campusId: 1, requestHash: 'a'.repeat(48), courseId: 2, term: ' Fall 2026 ', sessionAsa: 880001, slo: ['Write programs'] }))
  ok(
    JSON.stringify(Object.keys(body).sort()) === JSON.stringify(['campusId', 'courseId', 'requestHash', 'sessionAsa', 'slo', 'term']) && body.term === 'Fall 2026' && body.sessionAsa === 880001,
    'approve body has exactly the fields the API accepts (campusId, requestHash, courseId, term, sessionAsa, slo)'
  )

  let calls: Call[] = []
  const rec = { id: 5, status: 'seal_queued', asaId: 773957514, unsignedTxns: ['AA==', 'AQ=='] }
  const got = await issuanceClient.approve({ campusId: 1, requestHash: 'a'.repeat(48), courseId: 2, term: 'Fall 2026', sessionAsa: 880001, slo: [] }, fakeFetch(201, { success: true, data: rec }, calls))
  ok(calls.length === 1 && calls[0].url === '/api/badge-requests/approve' && calls[0].init?.method === 'POST', 'approve POSTs to /api/badge-requests/approve')
  ok((got as typeof rec).unsignedTxns?.length === 2, 'approve returns the record with the 2 unsigned seal txns')
  calls = []
  await issuanceClient.createRequest({ campusId: 1, studentRowId: 4, walletAddress: 'W', walletVerified: true }, fakeFetch(201, { success: true, data: {} }, calls))
  ok(calls[0].url === '/api/badge-requests' && calls[0].init?.method === 'POST', 'record a request POSTs to /api/badge-requests')
  calls = []
  await issuanceClient.verify(1, 'a'.repeat(48), fakeFetch(200, { success: true, data: {} }, calls))
  ok(calls[0].url === '/api/badge-requests/verify' && calls[0].init?.method === 'POST' && JSON.parse(String(calls[0].init?.body)).requestHash === 'a'.repeat(48), 'verify POSTs { campusId, requestHash } to /api/badge-requests/verify')
  calls = []
  await issuanceClient.sealed(5, ` ${'A'.repeat(52)} `, fakeFetch(200, { success: true, data: { ...rec, status: 'sealed' } }, calls))
  ok(calls[0].url === '/api/badge-requests/5/sealed' && calls[0].init?.method === 'POST' && JSON.parse(String(calls[0].init?.body)).txId === 'A'.repeat(52), 'record seal POSTs { txId } (trimmed) to /:id/sealed')
  calls = []
  await issuanceClient.release(5, fakeFetch(200, { success: true, data: { ...rec, status: 'released' } }, calls))
  ok(calls[0].url === '/api/badge-requests/5/release' && calls[0].init?.method === 'POST', 'release POSTs to /:id/release')
  calls = []
  await issuanceClient.list(4, fakeFetch(200, { success: true, data: { campusId: 4, mcTokenAsaId: 773957514, requests: [], issuances: [] } }, calls))
  ok(calls[0].url === '/api/badge-requests?campusId=4' && (calls[0].init?.method ?? 'GET') === 'GET', 'queue loads with GET /api/badge-requests?campusId=')

  // --- Errors read clearly ---------------------------------------------------------
  const e409main = await caught(issuanceClient.approve({ campusId: 1, requestHash: 'a'.repeat(48), courseId: 2, term: 'T', sessionAsa: 1, slo: [] }, fakeFetch(409, { success: false, error: MAINNET_BLOCKED_MESSAGE }, [])))
  const d409main = describeIssuanceError(e409main)
  ok(e409main instanceof IssuanceApiError && d409main.status === 409 && d409main.title === 'MainNet is blocked (409)' && d409main.message === MAINNET_BLOCKED_MESSAGE, 'MainNet 409 → "MainNet is blocked (409)" with the server message')
  ok(/pending next release/.test(MAINNET_BLOCKED_MESSAGE), 'MainNet message says recovery and reissue are pending next release')
  const optMsg = 'The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again.'
  const d409opt = describeIssuanceError(new IssuanceApiError(409, optMsg))
  ok(d409opt.title === 'Not allowed right now (409)' && d409opt.message === optMsg, 'student not opted in 409 → clear title + the server message')
  const d409hold = describeIssuanceError(new IssuanceApiError(409, 'ASA not found on chain. Nothing was recorded; check the ASA id and network.'))
  ok(d409hold.status === 409 && d409hold.title === 'Not allowed right now (409)', 'missing asset / holding 409 → clear title')
  const dDup = describeIssuanceError(new IssuanceApiError(409, alreadyApprovedMessage('seal_queued'), { status: 'seal_queued', issuanceId: 5 }))
  ok(dDup.title === 'Already approved (409)' && /waiting for its seal group/.test(dDup.message), 'duplicate approve (seal pending) → "Already approved (409)"')
  const dDupSealed = describeIssuanceError(new IssuanceApiError(409, alreadyApprovedMessage('sealed'), { status: 'sealed' }))
  ok(dDupSealed.title === 'Already approved (409)' && /sealed/.test(dDupSealed.message) && /cannot be approved again/.test(dDupSealed.message), 'duplicate approve (sealed metaBADGE) → "Already approved (409)", cannot be approved again')
  const e503 = await caught(issuanceClient.approve({ campusId: 1, requestHash: 'a'.repeat(48), courseId: 2, term: 'T', sessionAsa: 1, slo: [] }, fakeFetch(503, { success: false, error: NETWORK_UNCONFIRMED_MESSAGE }, [])))
  const d503 = describeIssuanceError(e503)
  ok(d503.status === 503 && d503.title === 'Algorand node unavailable (503)' && /Nothing was saved/.test(d503.message), 'algod outage 503 → "Algorand node unavailable (503)", nothing saved')
  const dRo = describeIssuanceError(new IssuanceApiError(503, 'Read-only demo', { readOnly: true }))
  ok(dRo.title === 'Read-only demo (503)', 'DEMO_READ_ONLY 503 is told apart from an algod outage')
  const eNet = await caught(issuanceClient.list(1, async () => { throw new TypeError('fetch failed') }))
  ok(eNet instanceof IssuanceApiError && eNet.status === null && describeIssuanceError(eNet).title === 'Server unreachable', 'network failure → "Server unreachable", no raw error')
  const e403 = describeIssuanceError(new IssuanceApiError(403, 'no'))
  ok(e403.title === 'No write access to this campus (403)', '403 → no write access')
  const eJunk = await caught(issuanceClient.list(1, async () => new Response('<html>', { status: 502 })))
  ok(eJunk instanceof IssuanceApiError && eJunk.status === 502 && /HTTP 502/.test(eJunk.message), 'non-JSON error body → status kept, generic message')

  // --- Stages, stats and parsing ----------------------------------------------------
  const row = (status: 'seal_queued' | 'sealed' | 'released' | null, studentId: number | null, verified = true): BadgeRequestRow => ({
    id: 1, requestHash: 'x', walletAddress: 'W', requestedAt: '', requestedBy: null,
    walletVerifiedAt: verified ? '2026-12-01T00:00:00.000Z' : null, verifiedBy: verified ? 'admin@example.edu' : null, hashVerified: false,
    student: studentId ? { id: studentId, studentId: `DEMO-${studentId}`, studentHash: null, archived: false, walletMatches: true } : null,
    issuance: status ? { id: 1, status, asaId: 773957514, courseId: 1, sessionAsa: 1, term: 'T', approvedAt: '' } : null,
  })
  ok(requestStage(row(null, 1)) === 'awaiting' && requestStage(row('released', 1)) === 'awaiting', 'verified, with no issuance or a released one → awaiting approval (can approve again)')
  ok(requestStage(row(null, 1, false)) === 'unverified' && !canApprove(row(null, 1, false)) && canApprove(row(null, 1)), 'an unverified request waits for identity and wallet verification and cannot be approved')
  ok(!canApprove({ ...row(null, 1), student: { id: 1, studentId: 'DEMO-1', studentHash: null, archived: false, walletMatches: false } }), 'a request whose wallet no longer matches the student cannot be approved')
  ok(requestStage(row('seal_queued', 1)) === 'seal_queued' && requestStage(row('sealed', 1)) === 'sealed', 'seal_queued and sealed stages')
  ok(STAGE_LABEL.sealed === 'Sealed metaBADGE' && !/metaBADGE/.test(STAGE_LABEL.seal_queued) && !/metaBADGE/.test(STAGE_LABEL.awaiting), 'only the sealed stage is called a metaBADGE')
  const st = queueStats([row(null, 1), row('released', 1), row('seal_queued', 2), row('sealed', 3), row(null, null), row(null, 4, false)])
  ok(st.total === 6 && st.unverified === 1 && st.awaiting === 3 && st.sealQueued === 1 && st.sealed === 1 && st.linkedStudents === 4, 'queue stats', JSON.stringify(st))
  ok(JSON.stringify(parseSloLines(' a \n\n b\r\n')) === '["a","b"]', 'SLOs: one per line, blanks dropped')
  ok(parseAsaId('880001') === 880001 && parseAsaId('0') === null && parseAsaId('-1') === null && parseAsaId('1.5') === null && parseAsaId('abc') === null, 'session ASA id must be a positive integer')
  ok(loraUrl('testnet', 'asset', 7) === 'https://lora.algokit.io/testnet/asset/7' && loraUrl('mainnet', 'transaction', 'X').includes('/testnet/'), 'explorer links stay on TestNet (no MainNet link)')

  // --- Student portal files off-chain requests ---------------------------------------------
  const studentPage = readFileSync(join(ROOT, 'app', 'student', 'page.tsx'), 'utf8')
  ok(!/badgeService\.createBadgeRequest|create_badge_request/.test(studentPage) && studentPage.includes('fileStudentBadgeRequest(accountAddress'), 'student portal files requests through the off-chain student request API, not the legacy badge app')
  ok(studentPage.includes('data-testid="request-filed"') && studentPage.includes('Pending campus verification') && studentPage.includes('data-testid="opt-in-hint"'), 'student portal shows request filed, pending campus verification and the opt-in hint')
  ok(/Read-only view of badges recorded for your wallet earlier/.test(studentPage) && !/issuer/i.test(studentPage), 'student portal keeps the read-only legacy badge display and never calls anything the issuer')
  const view = (over: Partial<StudentRequestsView> = {}): StudentRequestsView => ({
    walletAddress: 'W', linked: true, campuses: [], mcTokenAsaId: 773957514, optedIn: true, requests: [], ...over,
  })
  const srow = (stage: StudentRequestStage): StudentRequestsView['requests'][number] => ({ id: 1, requestHash: 'a'.repeat(48), campusId: 1, campusName: 'N', requestedAt: '', filedBy: 'student', stage })
  ok(canFileStudentRequest(view()) && !canFileStudentRequest(view({ linked: false })) && !canFileStudentRequest(null), 'student portal: a linked wallet with no open request can file one; an unlinked wallet cannot')
  ok(!canFileStudentRequest(view({ requests: [srow('pending_verification')] })) && !canFileStudentRequest(view({ requests: [srow('released')] })) && canFileStudentRequest(view({ requests: [srow('sealed')] })), 'student portal: no second request while one is open; a new one after a sealed metaBADGE')
  ok(STUDENT_STAGE_LABEL.pending_verification === 'Request filed: pending campus verification' && /Opt in to ASA 773957514/.test(optInHint(773957514)), 'student portal labels: request filed / pending campus verification; opt-in hint names ASA 773957514')
  const scalls: Call[] = []
  const fake = (status: number, body: unknown): FetchLike => (async (url: string, init?: RequestInit) => {
    scalls.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as FetchLike
  await loadStudentBadgeRequests('W1', 'tok-1', fake(200, { success: true, data: view() }))
  ok(scalls[0].url === '/api/student/badge-requests?walletAddress=W1' && (scalls[0].init?.method ?? 'GET') === 'GET', 'student portal loads GET /api/student/badge-requests?walletAddress=')
  await fileStudentBadgeRequest('W1', 'tok-1', undefined, fake(201, { success: true, data: srow('pending_verification') }))
  ok(scalls[1].url === '/api/student/badge-requests' && scalls[1].init?.method === 'POST' && JSON.stringify(JSON.parse(String(scalls[1].init?.body))) === JSON.stringify({ walletAddress: 'W1' }), 'student portal files with POST /api/student/badge-requests { walletAddress }')
  try {
    await fileStudentBadgeRequest('W1', 'tok-1', undefined, fake(503, { success: false, readOnly: true, error: 'This is a read-only demo of metaCAMPUS. Saving and editing are turned off.' }))
    ok(false, 'student portal: read-only demo refusal is shown')
  } catch (e) {
    ok(e instanceof Error && /read-only demo/.test(e.message), 'student portal: read-only demo refusal is shown')
  }

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
