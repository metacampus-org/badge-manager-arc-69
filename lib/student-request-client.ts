/**
 * Browser client for the student portal's off-chain badge requests
 * (GET/POST /api/student/badge-requests). Never signs or sends a transaction.
 */

export type StudentRequestStage =
  | "pending_verification"
  | "awaiting_approval"
  | "seal_queued"
  | "sealed"
  | "released"

export interface StudentRequestRow {
  id: number
  requestHash: string
  campusId: number
  campusName: string | null
  requestedAt: string
  filedBy: "student" | "campus"
  stage: StudentRequestStage
}

export interface StudentCampusOption {
  campusId: number
  campusName: string
}

export interface StudentRequestsView {
  walletAddress: string
  linked: boolean
  campuses: StudentCampusOption[]
  mcTokenAsaId: number
  optedIn: boolean | null
  requests: StudentRequestRow[]
}

export const STUDENT_STAGE_LABEL: Record<StudentRequestStage, string> = {
  pending_verification: "Request filed: pending campus verification",
  awaiting_approval: "Verified by your campus: awaiting approval",
  seal_queued: "Approved: waiting for the Treasury to sign the seal",
  sealed: "Sealed metaBADGE",
  released: "Seal group released: your campus can approve this request again",
}

export function optInHint(asaId: number): string {
  return `Your wallet has not opted in to mC Token (ASA ${asaId}). Opt in to ASA ${asaId} in your wallet so your campus can send your metaBADGE.`
}

/** A new request can be filed when the wallet is linked and none of its requests is still open. */
export function canFileStudentRequest(view: StudentRequestsView | null): boolean {
  if (!view || !view.linked) return false
  return !view.requests.some((r) => r.stage !== "sealed")
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

async function call<T>(url: string, init: RequestInit, fetchImpl: FetchLike): Promise<T> {
  let res: Response
  try {
    res = await fetchImpl(url, { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init.headers || {}) } })
  } catch {
    throw new Error("The server could not be reached. Check your connection and try again.")
  }
  const json = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: T }
  if (!res.ok || json.success === false) {
    throw new Error(typeof json.error === "string" && json.error ? json.error : `Request failed (HTTP ${res.status})`)
  }
  return json.data as T
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })

export function loadStudentBadgeRequests(walletAddress: string, token: string, fetchImpl: FetchLike = fetch): Promise<StudentRequestsView> {
  return call<StudentRequestsView>(
    `/api/student/badge-requests?walletAddress=${encodeURIComponent(walletAddress)}`,
    { method: "GET", headers: bearer(token) },
    fetchImpl
  )
}

export function fileStudentBadgeRequest(
  walletAddress: string,
  token: string,
  campusId?: number,
  fetchImpl: FetchLike = fetch
): Promise<StudentRequestRow> {
  return call<StudentRequestRow>(
    "/api/student/badge-requests",
    { method: "POST", headers: bearer(token), body: JSON.stringify(campusId ? { walletAddress, campusId } : { walletAddress }) },
    fetchImpl
  )
}

/**
 * Proof of wallet control for /api/student/badge-requests: a Bearer token issued after the wallet
 * signed. mC Wallet sign-in already gives the browser one. A Pera-connected wallet signs the
 * existing challenge (GET/POST /api/auth/challenge) with Pera's arbitrary-data signing; the app
 * never signs and holds no keys.
 */
export type SignChallenge = (message: string) => Promise<string>

export const WALLET_PROOF_NEEDED_MESSAGE =
  "Sign in with mC Wallet to see or file your badge requests."

export async function obtainWalletProofToken(
  walletAddress: string,
  existingToken: string | null,
  signChallenge: SignChallenge | null,
  fetchImpl: FetchLike = fetch
): Promise<string> {
  if (existingToken) return existingToken
  if (!signChallenge) throw new Error(WALLET_PROOF_NEEDED_MESSAGE)
  // /api/auth/challenge answers at the top level ({ success, nonce, message } and { success, token }),
  // not inside a `data` field, so it is read directly instead of through call().
  const start = await challengeJson<{ nonce?: string; message?: string }>(fetchImpl, "/api/auth/challenge", { method: "GET" })
  if (typeof start.nonce !== "string" || typeof start.message !== "string") {
    throw new Error("Could not start the wallet sign-in. Try again.")
  }
  const signature = await signChallenge(start.message)
  const done = await challengeJson<{ token?: string }>(fetchImpl, "/api/auth/challenge", {
    method: "POST",
    body: JSON.stringify({ address: walletAddress, nonce: start.nonce, signature }),
  })
  if (typeof done.token !== "string" || !done.token) {
    throw new Error("The wallet sign-in was not accepted. Try again.")
  }
  return done.token
}

async function challengeJson<T extends object>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit
): Promise<T> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      cache: "no-store",
      ...init,
      headers: { "Content-Type": "application/json", ...(init.headers || {}) },
    })
  } catch {
    throw new Error("The server could not be reached. Check your connection and try again.")
  }
  const json = (await res.json().catch(() => ({}))) as T & { success?: boolean; error?: string }
  if (!res.ok || json.success === false) {
    throw new Error(typeof json.error === "string" && json.error ? json.error : `Request failed (HTTP ${res.status})`)
  }
  return json
}
