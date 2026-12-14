/**
 * Browser-side client for the metaBADGE issuance APIs used by the /university-admin dashboard.
 *
 *   GET  /api/badge-requests?campusId=        off-chain requests + student + active issuance
 *   POST /api/badge-requests                  record a request for a linked student (campus-verified wallet)
 *   POST /api/badge-requests/verify           record that the campus verified identity and wallet
 *   POST /api/badge-requests/approve          check the mC Token opt-in, queue the unsigned seal group
 *   GET  /api/badge-requests/:id              one issuance, with fresh unsigned txns while seal_queued
 *   POST /api/badge-requests/:id/sealed       record the txId of the human-signed seal group
 *   POST /api/badge-requests/:id/release      set aside an unsigned seal group so the request can be approved again
 *   POST /api/auth/treasury/challenge         start a campus Treasury sign-in with Badge Manager iOS (QR + deep link)
 *   GET  /api/auth/treasury/status?sid=       poll it; sets the mc_treasury_auth cookie once verified
 *
 * Approve and Record seal need a Treasury sign-in for the campus (any admin role); without one the
 * server answers 403 "Sign in with Badge Manager iOS as the campus Treasury".
 *
 * The seal group is [0] axfer of 1 mC Token to the student with the seal note (a clawback-authority
 * transfer when the student's holding is already frozen), [1] afrz of the student's holding.
 * Nothing here signs or sends a transaction: the dashboard only shows the unsigned group for a
 * human to sign in the Treasury wallet. No React imports, so the checks can run it in Node.
 */

export type IssuanceStatus = "seal_queued" | "sealed" | "released"

export interface SealStepView {
  index: number
  /** "acfg" appears only on an issuance queued in an earlier format (release it and approve again). */
  type: "axfer" | "afrz" | "acfg"
  from: string
  assetId: number
  /** axfer only: "axfer" (plain transfer) or "clawback" (clawback-authority transfer, assetSender = Treasury). */
  path?: "axfer" | "clawback"
  assetSender?: string | null
  to?: string
  target?: string
  amount?: number
  frozen?: boolean
  noteBytes?: number
  noteJson?: string
}

export interface IssuanceRecordView {
  id: number
  campusId: number
  requestHash: string
  courseId: number
  sessionAsa: number
  walletAddress: string
  issuerAddress: string
  term: string
  status: IssuanceStatus
  asaId: number
  network: string
  approvedAt: string
  approvedBy: string | null
  sealTxId: string | null
  sealedAt: string | null
  sealChainVerified: boolean
  releasedAt: string | null
  seal?: { steps: SealStepView[]; instruction: string; signed: false; atomic: true; network: string; transferPath?: "axfer" | "clawback" }
  /** Base64 msgpack unsigned txns in group order, or null when algod could not be reached. */
  unsignedTxns?: string[] | null
  notice?: string
  /** True when the unsigned group is withheld until a Treasury sign-in for the campus. */
  treasuryAuthRequired?: boolean
}

export interface BadgeRequestRow {
  id: number
  requestHash: string
  walletAddress: string
  requestedAt: string
  requestedBy: string | null
  walletVerifiedAt: string | null
  verifiedBy: string | null
  hashVerified: boolean
  student: { id: number; studentId: string; studentHash: string | null; archived: boolean; walletMatches: boolean } | null
  issuance: { id: number; status: IssuanceStatus; asaId: number; courseId: number; sessionAsa: number; term: string; approvedAt: string } | null
}

export interface TreasuryAuthView {
  /** True when this browser holds a valid Treasury sign-in for the campus. */
  authorized: boolean
  treasury: string | null
  /** Why Approve and Record seal are disabled, or null when authorized. */
  message: string | null
}

export interface BadgeRequestList {
  campusId: number
  mcTokenAsaId: number
  requests: BadgeRequestRow[]
  issuances: IssuanceRecordView[]
  treasuryAuth?: TreasuryAuthView
}

export const issuanceUrls = {
  list: (campusId: number) => `/api/badge-requests?campusId=${encodeURIComponent(String(campusId))}`,
  create: "/api/badge-requests",
  verify: "/api/badge-requests/verify",
  approve: "/api/badge-requests/approve",
  get: (id: number) => `/api/badge-requests/${id}`,
  sealed: (id: number) => `/api/badge-requests/${id}/sealed`,
  release: (id: number) => `/api/badge-requests/${id}/release`,
  treasuryChallenge: "/api/auth/treasury/challenge",
  treasuryStatus: (sid: string) => `/api/auth/treasury/status?sid=${encodeURIComponent(sid)}`,
} as const

export const GENERIC_ERROR_MESSAGE = "Something went wrong. Try again."

export class IssuanceApiError extends Error {
  constructor(public status: number | null, message: string, public details: Record<string, unknown> = {}) {
    super(message)
    this.name = "IssuanceApiError"
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** fetch + JSON envelope ({ success, data } / { success: false, error }). Throws IssuanceApiError. */
export async function issuanceApi<T>(url: string, init: RequestInit = {}, fetchImpl: FetchLike = fetch): Promise<T> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      headers: { "Content-Type": "application/json", ...(init.headers || {}) },
    })
  } catch {
    throw new IssuanceApiError(null, "The Badge Manager server could not be reached. Check your connection and try again.")
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok || json.success === false) {
    const { success: _s, error, data: _d, ...details } = json
    throw new IssuanceApiError(res.status, typeof error === "string" && error ? error : `Request failed (HTTP ${res.status})`, details)
  }
  return json.data as T
}

export interface ApproveInput {
  campusId: number
  requestHash: string
  courseId: number
  term: string
  sessionAsa: number
  slo: string[]
}

export function approveBody(input: ApproveInput): string {
  return JSON.stringify({
    campusId: input.campusId,
    requestHash: input.requestHash,
    courseId: input.courseId,
    term: input.term.trim(),
    sessionAsa: input.sessionAsa,
    slo: input.slo,
  })
}

export interface CreateRequestInput {
  campusId: number
  studentRowId: number
  walletAddress: string
  /** The campus confirms it verified the student's identity and that this wallet is theirs. */
  walletVerified: boolean
}

export function createRequestBody(input: CreateRequestInput): string {
  return JSON.stringify({
    campusId: input.campusId,
    studentRowId: input.studentRowId,
    walletAddress: input.walletAddress.trim(),
    walletVerified: input.walletVerified === true,
  })
}

export const issuanceClient = {
  list: (campusId: number, f?: FetchLike) => issuanceApi<BadgeRequestList>(issuanceUrls.list(campusId), {}, f),
  createRequest: (input: CreateRequestInput, f?: FetchLike) =>
    issuanceApi<BadgeRequestRow>(issuanceUrls.create, { method: "POST", body: createRequestBody(input) }, f),
  verify: (campusId: number, requestHash: string, f?: FetchLike) =>
    issuanceApi<BadgeRequestRow>(issuanceUrls.verify, { method: "POST", body: JSON.stringify({ campusId, requestHash }) }, f),
  approve: (input: ApproveInput, f?: FetchLike) =>
    issuanceApi<IssuanceRecordView>(issuanceUrls.approve, { method: "POST", body: approveBody(input) }, f),
  get: (id: number, f?: FetchLike) => issuanceApi<IssuanceRecordView>(issuanceUrls.get(id), {}, f),
  sealed: (id: number, txId: string, f?: FetchLike) =>
    issuanceApi<IssuanceRecordView>(issuanceUrls.sealed(id), { method: "POST", body: JSON.stringify({ txId: txId.trim() }) }, f),
  release: (id: number, f?: FetchLike) =>
    issuanceApi<IssuanceRecordView>(issuanceUrls.release(id), { method: "POST", body: JSON.stringify({}) }, f),
}

/** One SLO per line; blank lines dropped. */
export function parseSloLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** A positive integer ASA id, or null. */
export function parseAsaId(text: string): number | null {
  const t = text.trim()
  if (!/^\d{1,16}$/.test(t)) return null
  const n = Number(t)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export const TX_ID_PATTERN = /^[A-Z2-7]{52}$/

/** Title + message for an issuance API error, so 409 and 503 read clearly on the dashboard. */
export function describeIssuanceError(error: unknown): { status: number | null; title: string; message: string } {
  if (!(error instanceof IssuanceApiError)) {
    // Never show a raw error message (it may carry URLs or internals); the cause goes to the console only.
    if (typeof console !== "undefined") console.error("[issuance-client] unexpected error:", error)
    return { status: null, title: "Something went wrong", message: GENERIC_ERROR_MESSAGE }
  }
  const { status, message, details } = error
  let title: string
  switch (status) {
    case 409:
      title = /mainnet/i.test(message)
        ? "MainNet is blocked (409)"
        : /^already approved/i.test(message)
          ? "Already approved (409)"
          : "Not allowed right now (409)"
      break
    case 503:
      title = details.readOnly === true ? "Read-only demo (503)" : "Algorand node unavailable (503)"
      break
    case 400:
      title = "Check the form (400)"
      break
    case 401:
      title = "Sign in required (401)"
      break
    case 403:
      title = details.treasuryAuthRequired === true ? "Treasury sign-in required (403)" : "No write access to this campus (403)"
      break
    case 404:
      title = "Not found (404)"
      break
    case null:
      title = "Server unreachable"
      break
    default:
      title = `Request failed (${status})`
  }
  return { status, title, message }
}

export type QueueFilter = "all" | "unverified" | "awaiting" | "seal_queued" | "sealed"
export type RequestStage = "unverified" | "awaiting" | "seal_queued" | "sealed"

/** Where a request is in the flow. A released issuance means the request can be approved again. */
export function requestStage(row: Pick<BadgeRequestRow, "issuance" | "walletVerifiedAt">): RequestStage {
  const s = row.issuance?.status
  if (s === "seal_queued") return "seal_queued"
  if (s === "sealed") return "sealed"
  return row.walletVerifiedAt ? "awaiting" : "unverified"
}

export const STAGE_LABEL: Record<RequestStage, string> = {
  unverified: "Waiting for identity and wallet verification",
  awaiting: "Awaiting approval",
  seal_queued: "Approved: seal group waiting to be signed",
  sealed: "Sealed metaBADGE",
}

/** True when the request can be approved now: verified, and the student is active with the same linked wallet. */
export function canApprove(row: Pick<BadgeRequestRow, "issuance" | "walletVerifiedAt" | "student">): boolean {
  return requestStage(row) === "awaiting" && !!row.student && !row.student.archived && row.student.walletMatches
}

export function queueStats(rows: BadgeRequestRow[]) {
  const stages = rows.map(requestStage)
  return {
    total: rows.length,
    unverified: stages.filter((s) => s === "unverified").length,
    awaiting: stages.filter((s) => s === "awaiting").length,
    sealQueued: stages.filter((s) => s === "seal_queued").length,
    sealed: stages.filter((s) => s === "sealed").length,
    linkedStudents: new Set(rows.filter((r) => r.student).map((r) => r.student!.id)).size,
  }
}

export function loraUrl(network: string, kind: "transaction" | "asset", id: string | number): string {
  const net = network === "localnet" ? "localnet" : "testnet"
  return `https://lora.algokit.io/${net}/${kind}/${encodeURIComponent(String(id))}`
}
