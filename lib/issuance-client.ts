/**
 * Browser-side client for the metaBADGE issuance APIs used by the /university-admin dashboard.
 *
 *   GET  /api/badge-requests?campusId=        on-chain requests + linked student + issuance
 *   POST /api/badge-requests/approve          reserve a blank mC Token, queue the unsigned seal group
 *   GET  /api/badge-requests/:id              one issuance, with fresh unsigned txns while seal_queued
 *   POST /api/badge-requests/:id/sealed       record the txId of the human-signed seal group
 *   POST /api/badge-requests/:id/release      return the reserved blank mC Token to the pool
 *
 * The seal group is [0] acfg seal with the ARC-69 note, [1] axfer to the student, [2] afrz.
 * Nothing here signs or sends a transaction: the dashboard only shows the unsigned group for a
 * human to sign in the Treasury wallet. No React imports, so the checks can run it in Node.
 */

export type IssuanceStatus = "seal_queued" | "sealed" | "released"

export interface SealStepView {
  index: number
  type: "acfg" | "axfer" | "afrz"
  from: string
  assetId: number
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
  seal?: { steps: SealStepView[]; instruction: string; signed: false; atomic: true; network: string }
  /** Base64 msgpack unsigned txns in group order, or null when algod could not be reached. */
  unsignedTxns?: string[] | null
  notice?: string
}

export interface BadgeRequestRow {
  requestHash: string
  sender: string | null
  requestedAt: number | null
  txId: string | null
  student: { id: number; studentId: string; studentHash: string | null } | null
  issuance: { id: number; status: IssuanceStatus; asaId: number; courseId: number; sessionAsa: number; term: string; approvedAt: string } | null
}

export interface BadgeRequestList {
  appId: number | null
  notices: string[]
  studentIdVerify: boolean
  hiddenUnlinked: number
  requests: BadgeRequestRow[]
  issuances: IssuanceRecordView[]
}

export const issuanceUrls = {
  list: (campusId: number) => `/api/badge-requests?campusId=${encodeURIComponent(String(campusId))}`,
  approve: "/api/badge-requests/approve",
  get: (id: number) => `/api/badge-requests/${id}`,
  sealed: (id: number) => `/api/badge-requests/${id}/sealed`,
  release: (id: number) => `/api/badge-requests/${id}/release`,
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

export const issuanceClient = {
  list: (campusId: number, f?: FetchLike) => issuanceApi<BadgeRequestList>(issuanceUrls.list(campusId), {}, f),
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
      title = "No write access to this campus (403)"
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

export type QueueFilter = "all" | "awaiting" | "seal_queued" | "sealed"

/** Where a request is in the flow. A released issuance means the request can be approved again. */
export function requestStage(row: Pick<BadgeRequestRow, "issuance">): "awaiting" | "seal_queued" | "sealed" {
  const s = row.issuance?.status
  if (s === "seal_queued") return "seal_queued"
  if (s === "sealed") return "sealed"
  return "awaiting"
}

export const STAGE_LABEL: Record<ReturnType<typeof requestStage>, string> = {
  awaiting: "Awaiting approval",
  seal_queued: "Approved: seal group waiting to be signed",
  sealed: "Sealed metaBADGE",
}

export function queueStats(rows: BadgeRequestRow[]) {
  const stages = rows.map(requestStage)
  return {
    total: rows.length,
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
