/**
 * Server-only: campus Treasury sign-in with Badge Manager iOS (treasury-auth-protocol-v1).
 *
 * A Google-signed-in admin may Approve (build and queue the unsigned seal group) and Record seal
 * only after proving, from Badge Manager iOS, control of the campus Treasury address (an ed25519
 * Algorand account). The phone signs ONLY the challenge message below, never a transaction.
 *
 *  1. Browser POSTs /api/auth/treasury/challenge { campusId }. The server creates a one-time
 *     session { sid, nonce } bound to the Google admin session, the campus, its Treasury address
 *     (campus row first, then the env fallbacks) and the callback origin, and returns the deep link
 *       mcbadgemanager://treasury-auth?v=2&purpose=<login|step-up>&sid=…&nonce=…&campus=…&treasury=…&network=testnet&callback=<origin>/api/auth/treasury/callback
 *  2. Badge Manager iOS signs "MX" ++ message bytes with the Treasury key (algosdk.signBytes format)
 *     and POSTs { v: 2, sid, nonce, address, signature } (no purpose; the server uses the row) to the callback.
 *  3. The server checks the session, nonce, network, that the signer is the campus Treasury (still,
 *     at callback time) and the ed25519 signature (algosdk.verifyBytes), and marks it verified.
 *  4. The browser polls GET /api/auth/treasury/status?sid=… with the same Google session and gets
 *     the httpOnly mc_treasury_auth cookie { adminSessionId, campusId, treasury, exp } (15 minutes).
 *
 * The cookie is valid only for the same Google session, the same campus and while that campus still
 * has the same Treasury address. The app never holds keys, signs or submits. TestNet only.
 *
 * Pending sign-ins are rows in treasury_auth_sessions (SQLite or Postgres), so a challenge on one
 * serverless instance can be completed by a callback or status poll on another. The sid and nonce
 * stay random (32 and 48 lowercase hex, as the protocol requires); the state is looked up by sid.
 *
 * Treasury-only login (protocol section 7): the same challenge, callback and status endpoints with
 * purpose 'login' and no Google session. The browser that starts it is bound by the short-lived
 * mc_treasury_login_pending cookie instead of a Google session. The campus picked before the QR is
 * only the entry point for the deep link: the callback accepts the login when the signer is the
 * Treasury of at least one active campus, and the login then covers every such campus. When the
 * signer is the Treasury of no campus the sign-in ends with "This wallet isn't the Treasury for any
 * campus." and no session. A verified login gives the mc_treasury_login cookie (one hour, scoped to
 * the signer's campuses); see lib/treasury-login.ts.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'
import algosdk from 'algosdk'
import type { NextRequest, NextResponse } from 'next/server'
import { AcademicError } from './academic-structure'
import { ADMIN_COOKIE_NAME, ADMIN_TOKEN_HEADER } from './admin-session-token'
import { getConfiguredNetwork } from './algorand-network'
import { MAINNET_BLOCKED_MESSAGE, isMainnetLike } from './issuance-network'
import { getSessionSecret, shortSid } from './mc-wallet-auth'
import { rateLimit, peekRateLimit } from './rate-limit'
import { getCatalogStore, getTreasuryAuthStore, getTreasuryAuthDb } from './storage'
import type {
  TreasuryAuthPurpose,
  TreasuryAuthSessionRepo,
  TreasuryAuthSessionRow,
  TreasuryAuthSessionStatus,
  TreasuryLoginFailure,
} from './treasury-auth-store'
import { TREASURY_AUTH_PRUNE_GRACE_MS } from './treasury-auth-store'
import { loginScopeTreasuryForCampus, treasuryAddressForCampus, type CampusTreasuryRef } from './treasury'
import { treasuryLoginCoversCampus } from './treasury-login'
import {
  SIGNER_NOT_TREASURY_MESSAGE,
  TREASURY_AUTH_COOKIE,
  TREASURY_AUTH_REQUIRED_MESSAGE,
  TREASURY_LOGIN_COOKIE,
  TREASURY_LOGIN_NO_CAMPUS_MESSAGE,
  TREASURY_NOT_CONFIGURED_MESSAGE,
} from './treasury-messages'
import { campusIdsForTreasury, hasGoogleAdminToken, verifyTreasuryLoginCookieSync } from './treasury-login'
import { signTreasuryLoginToken } from './treasury-login-token'
import { TreasuryLoginSessionRepo } from './treasury-login-store'

export {
  SIGNER_NOT_TREASURY_MESSAGE,
  TREASURY_AUTH_COOKIE,
  TREASURY_AUTH_REQUIRED_MESSAGE,
  TREASURY_LOGIN_NO_CAMPUS_MESSAGE,
  TREASURY_LOGIN_PENDING_COOKIE,
} from './treasury-messages'

export const TREASURY_AUTH_PROTOCOL_VERSION = 2

/** 400 text when a callback sends protocol v1 (a callback with another version gets "Unsupported protocol version"). */
export const TREASURY_AUTH_UPDATE_APP_MESSAGE = 'Update mC Manager to the latest version.'
export const TREASURY_AUTH_SESSION_TTL_MS = 5 * 60 * 1000
export const TREASURY_AUTH_COOKIE_TTL_SEC = 15 * 60
export const TREASURY_AUTH_NETWORK = 'testnet'
export const TREASURY_AUTH_DEEP_LINK_BASE = 'mcbadgemanager://treasury-auth'
export const TREASURY_AUTH_CALLBACK_PATH = '/api/auth/treasury/callback'
const COOKIE_PURPOSE = 'mc-treasury-auth-v1'

export type TreasuryAuthStatus = TreasuryAuthSessionStatus

/** A sign-in session row (database table treasury_auth_sessions). */
export type TreasuryAuthSession = TreasuryAuthSessionRow

/** A sid is 16 random bytes, 32 lowercase hex characters; a nonce is 24 random bytes, 48. The wire format is fixed by the protocol. */
export const TREASURY_SID_PATTERN = /^[0-9a-f]{32}$/
export const TREASURY_NONCE_PATTERN = /^[0-9a-f]{48}$/

/** Callback bodies are tiny ({ v, sid, nonce, address, signature } is about 300 bytes); refuse more than this before parsing. */
export const TREASURY_CALLBACK_MAX_BYTES = 4096

/** Failed callbacks allowed per sid per minute (per instance), then 429. */
export const TREASURY_CALLBACK_FAILURES_PER_SID = 10

/** Session state lives in the database, so any instance can complete a sign-in another instance started. */
function sessions(): TreasuryAuthSessionRepo {
  return getTreasuryAuthStore()
}

/** Dev-only diagnostics (never in production; never signatures, nonces, cookies or tokens; sid prefix only). */
export function treasuryAuthDevLog(message: string): void {
  if (process.env.NODE_ENV === 'production') return
  console.log(`[treasury-auth] ${message}`)
}

export { shortSid }

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Stable id of the Google admin session on this request: SHA-256 of the admin session token the
 * server accepted (x-metacampus-admin-token header first, then the mc_admin_session cookie, the
 * same order as verifyAdminFromRequestParts). A new Google sign-in gives a new id.
 */
export function adminSessionIdFromParts(headers: Headers, getCookie: (name: string) => string | undefined): string | null {
  const token = headers.get(ADMIN_TOKEN_HEADER)?.trim() || getCookie(ADMIN_COOKIE_NAME)?.trim() || ''
  if (!token) return null
  return createHash('sha256').update(token).digest('hex').slice(0, 32)
}

export function adminSessionIdFromRequest(request: NextRequest): string | null {
  return adminSessionIdFromParts(request.headers, (name) => request.cookies.get(name)?.value)
}

/** The browser token in mc_treasury_login_pending: 32 random bytes, 64 lowercase hex. */
export const TREASURY_LOGIN_BROWSER_PATTERN = /^[0-9a-f]{64}$/

/** Owner id stored in adminTokenHash for a login sign-in: "login:" + SHA-256 of the browser token (never equal to a Google session id). */
export function loginOwnerId(browserToken: string | null | undefined): string | null {
  if (!browserToken || !TREASURY_LOGIN_BROWSER_PATTERN.test(browserToken)) return null
  return 'login:' + createHash('sha256').update(browserToken).digest('hex').slice(0, 32)
}

export function newLoginBrowserToken(): string {
  return randomBytes(32).toString('hex')
}

/** The exact UTF-8 text Badge Manager iOS signs (protocol section 2). "\n" separators, no trailing newline. */
export function buildTreasuryAuthMessage(origin: string, campusId: number, treasury: string, sid: string, nonce: string, purpose: TreasuryAuthPurpose): string {
  return [
    `metaCAMPUS Treasury sign-in v${TREASURY_AUTH_PROTOCOL_VERSION}`,
    `purpose: ${purpose}`,
    `origin: ${origin}`,
    `campus: ${campusId}`,
    `treasury: ${treasury}`,
    `network: ${TREASURY_AUTH_NETWORK}`,
    `session: ${sid}`,
    `nonce: ${nonce}`,
  ].join('\n')
}

/** mcbadgemanager://treasury-auth?v=2&purpose=<login|step-up>&sid=…&nonce=…&campus=…&treasury=…&network=testnet&callback=… (values URL-encoded). */
export function buildTreasuryAuthDeepLink(s: Pick<TreasuryAuthSession, 'sid' | 'nonce' | 'campusId' | 'treasury' | 'origin' | 'purpose'>): string {
  const params = new URLSearchParams({
    v: String(TREASURY_AUTH_PROTOCOL_VERSION),
    purpose: s.purpose,
    sid: s.sid,
    nonce: s.nonce,
    campus: String(s.campusId),
    treasury: s.treasury,
    network: TREASURY_AUTH_NETWORK,
    callback: `${s.origin}${TREASURY_AUTH_CALLBACK_PATH}`,
  })
  return `${TREASURY_AUTH_DEEP_LINK_BASE}?${params.toString()}`
}

/** 409 with MAINNET_BLOCKED_MESSAGE when the configured network is MainNet-like. */
export function assertTreasuryAuthNetwork(network: string = getConfiguredNetwork() || TREASURY_AUTH_NETWORK): void {
  if (isMainnetLike(network)) throw new AcademicError(409, MAINNET_BLOCKED_MESSAGE)
}

export interface TreasuryChallenge {
  sid: string
  nonce: string
  campusId: number
  treasury: string
  expiresAt: number
  deepLink: string
  /** The QR payload: the deep link itself. */
  qr: string
  callback: string
}

/**
 * Start a Treasury sign-in for a campus (protocol section 1). The caller has already checked the
 * Google admin session and campus scope. Treasury unresolved → 409; MainNet → 409. The session is
 * stored in the database (random sid and nonce; nothing is encoded in them) and old rows are pruned.
 */
export async function beginTreasuryAuth(input: {
  campus: CampusTreasuryRef
  adminSessionId: string
  origin: string
  network?: string
  repo?: TreasuryAuthSessionRepo
  /** 'step-up' (default): a Google admin; 'login': a Treasury-only login (adminSessionId is loginOwnerId()). */
  purpose?: TreasuryAuthPurpose
}): Promise<TreasuryChallenge> {
  assertTreasuryAuthNetwork(input.network)
  const treasury = treasuryAddressForCampus(input.campus)
  if (!treasury) throw new AcademicError(409, TREASURY_NOT_CONFIGURED_MESSAGE)
  const repo = input.repo ?? sessions()
  const now = Date.now()
  await repo.prune(now)
  const session: TreasuryAuthSession = {
    purpose: input.purpose ?? 'step-up',
    failure: null,
    sid: randomBytes(16).toString('hex'),
    nonce: randomBytes(24).toString('hex'),
    campusId: input.campus.id,
    treasury,
    origin: new URL(input.origin).origin,
    adminTokenHash: input.adminSessionId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + TREASURY_AUTH_SESSION_TTL_MS).toISOString(),
    status: 'pending',
  }
  await repo.create(session)
  const deepLink = buildTreasuryAuthDeepLink(session)
  return {
    sid: session.sid,
    nonce: session.nonce,
    campusId: session.campusId,
    treasury,
    expiresAt: now + TREASURY_AUTH_SESSION_TTL_MS,
    deepLink,
    qr: deepLink,
    callback: `${session.origin}${TREASURY_AUTH_CALLBACK_PATH}`,
  }
}

export type TreasuryCallbackBody = {
  v?: unknown
  sid?: unknown
  nonce?: unknown
  address?: unknown
  signature?: unknown
}

export type TreasuryCallbackResult = { ok: true; sid: string } | { ok: false; status: number; error: string }

/** Standard padded base64 of exactly 64 bytes: 88 characters ending in "==", canonical (re-encodes to itself). */
export const TREASURY_SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{86}==$/

function decodeSignature(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || value.length !== 88 || !TREASURY_SIGNATURE_PATTERN.test(value)) return null
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== 64 || bytes.toString('base64') !== value) return null
  return new Uint8Array(bytes)
}

/**
 * Validate the callback from Badge Manager iOS (protocol section 4), in this order: v is the number
 * 1; the session exists and is not expired or collected (410) and not already verified (409); nonce
 * (401, constant time); network not MainNet (409); address == session Treasury == the campus
 * Treasury now (403); ed25519 signature over "MX" ++ message (401). Then pending → verified is one
 * conditional UPDATE: of N concurrent identical callbacks exactly one wins, the rest get 409.
 * currentTreasury resolves the campus Treasury at callback time.
 */
export async function handleTreasuryCallback(
  body: TreasuryCallbackBody,
  currentTreasury: (campusId: number) => Promise<string | null>,
  network: string = getConfiguredNetwork() || TREASURY_AUTH_NETWORK,
  repo: TreasuryAuthSessionRepo = sessions(),
  campusesForTreasury: (address: string) => Promise<number[]> = campusIdsForTreasury
): Promise<TreasuryCallbackResult> {
  if (body.v !== TREASURY_AUTH_PROTOCOL_VERSION) {
    return { ok: false, status: 400, error: body.v === 1 || body.v === '1' ? TREASURY_AUTH_UPDATE_APP_MESSAGE : 'Unsupported protocol version' }
  }
  if (typeof body.sid !== 'string' || !body.sid || typeof body.nonce !== 'string' || !body.nonce) {
    return { ok: false, status: 400, error: 'sid and nonce required' }
  }
  const expired = { ok: false as const, status: 410, error: 'Treasury sign-in request expired. Scan a new QR.' }
  if (!TREASURY_SID_PATTERN.test(body.sid)) return expired
  const session = await repo.get(body.sid)
  if (!session || session.status === 'collected' || Date.now() >= Date.parse(session.expiresAt)) return expired
  if (session.status !== 'pending') return { ok: false, status: 409, error: 'Treasury sign-in request already used' }
  if (!safeEqual(session.nonce, body.nonce)) return { ok: false, status: 401, error: 'Nonce mismatch' }
  if (isMainnetLike(network)) return { ok: false, status: 409, error: MAINNET_BLOCKED_MESSAGE }
  if (typeof body.address !== 'string' || !body.address) {
    return { ok: false, status: 400, error: 'address required' }
  }
  const current = await currentTreasury(session.campusId)
  const signature = decodeSignature(body.signature)
  const message = new TextEncoder().encode(
    // The purpose comes from the stored row, never from the client.
    buildTreasuryAuthMessage(session.origin, session.campusId, session.treasury, session.sid, session.nonce, session.purpose)
  )
  const signedBy = (address: string) => {
    try {
      return !!signature && algosdk.verifyBytes(message, signature, address)
    } catch {
      return false
    }
  }
  const signerIsCampusTreasury = !!current && safeEqual(body.address, session.treasury) && safeEqual(body.address, current)
  if (session.purpose === 'login') {
    // The picked campus is only the entry point: the login covers every active campus whose resolved
    // Treasury is the signer, so the signer must be some active campus's Treasury (else fail closed).
    const signerIsAnyTreasury = (await campusesForTreasury(body.address)).length > 0
    if (!signerIsAnyTreasury) {
      // Fail closed. Record why only after the signer has proven its key, so someone who only saw the
      // QR cannot end another person's login; then the sid is spent and the browser shows the reason.
      if (!signedBy(body.address)) return { ok: false, status: 401, error: 'Invalid Treasury signature' }
      const failure: TreasuryLoginFailure = 'no-campus'
      await repo.markFailed(session.sid, failure)
      return { ok: false, status: 403, error: loginFailureMessage(failure) }
    }
  } else {
    if (!current) return { ok: false, status: 409, error: TREASURY_NOT_CONFIGURED_MESSAGE }
    if (!signerIsCampusTreasury) return { ok: false, status: 403, error: SIGNER_NOT_TREASURY_MESSAGE }
  }
  if (!signedBy(body.address)) return { ok: false, status: 401, error: 'Invalid Treasury signature' }
  const verified =
    session.purpose === 'login'
      ? await repo.markLoginVerified(session.sid, body.address, new Date().toISOString())
      : await repo.markVerified(session.sid, new Date().toISOString())
  if (verified) return { ok: true, sid: session.sid }
  // Lost the race (or it expired meanwhile): say why from the row as it is now.
  const after = await repo.get(session.sid)
  if (after && after.status === 'verified') return { ok: false, status: 409, error: 'Treasury sign-in request already used' }
  return expired
}

/** Text the browser shows for a refused Treasury login. */
export function loginFailureMessage(failure: TreasuryLoginFailure): string {
  return failure === 'no-campus' ? TREASURY_LOGIN_NO_CAMPUS_MESSAGE : SIGNER_NOT_TREASURY_MESSAGE
}

/** Per-sid failed-callback limiter (in memory, per instance): true while this sid may still be tried. */
export function callbackFailuresAllowed(sid: unknown): boolean {
  if (typeof sid !== 'string' || !TREASURY_SID_PATTERN.test(sid)) return true
  return peekRateLimit('treasury-callback-fail:' + sid, TREASURY_CALLBACK_FAILURES_PER_SID, 60_000)
}

export function recordCallbackFailure(sid: unknown): void {
  if (typeof sid !== 'string' || !TREASURY_SID_PATTERN.test(sid)) return
  rateLimit('treasury-callback-fail:' + sid, TREASURY_CALLBACK_FAILURES_PER_SID, 60_000)
}

export class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large')
    this.name = 'BodyTooLargeError'
  }
}

/** Read a request body as text, refusing more than maxBytes: by Content-Length first, then while streaming. Never calls request.json(). */
export async function readBodyTextCapped(request: Request, maxBytes: number = TREASURY_CALLBACK_MAX_BYTES): Promise<string> {
  const declared = request.headers.get('content-length')
  if (declared && Number(declared) > maxBytes) throw new BodyTooLargeError()
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new BodyTooLargeError()
    }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return new TextDecoder().decode(all)
}

export type TreasuryStatusResult =
  | { status: 'pending'; expiresAt: number }
  | { status: 'expired' }
  | { status: 'unknown' }
  | { status: 'verified'; campusId: number; treasury: string; cookie: string; cookieExp: number }

/**
 * Browser poll (protocol section 5). Only the Google admin session that started the sign-in may
 * collect it ('unknown' otherwise). When verified, the row moves verified → collected in one
 * conditional UPDATE and only the caller that made the change gets the signed cookie value.
 */
export async function pollTreasuryAuth(
  sid: string,
  adminSessionId: string | null,
  nowMs = Date.now(),
  repo: TreasuryAuthSessionRepo = sessions()
): Promise<TreasuryStatusResult> {
  if (!TREASURY_SID_PATTERN.test(sid)) return { status: 'expired' }
  const session = await repo.get(sid)
  if (!session || session.status === 'collected') return { status: 'expired' }
  if (session.purpose !== 'step-up') return { status: 'unknown' }
  if (!adminSessionId || !safeEqual(session.adminTokenHash, adminSessionId)) return { status: 'unknown' }
  const expiresAt = Date.parse(session.expiresAt)
  if (session.status === 'verified') {
    // A verified sign-in can still be collected for a short grace period after its expiry.
    if (nowMs > expiresAt + TREASURY_AUTH_PRUNE_GRACE_MS) return { status: 'expired' }
    if (!(await repo.markCollected(sid))) return { status: 'expired' }
    const exp = Math.floor(nowMs / 1000) + TREASURY_AUTH_COOKIE_TTL_SEC
    return {
      status: 'verified',
      campusId: session.campusId,
      treasury: session.treasury,
      cookie: signTreasuryAuthCookie({ adminSessionId, campusId: session.campusId, treasury: session.treasury, exp }),
      cookieExp: exp,
    }
  }
  if (nowMs > expiresAt) return { status: 'expired' }
  return { status: 'pending', expiresAt }
}

export type TreasuryLoginStatusResult =
  | { status: 'pending'; expiresAt: number }
  | { status: 'expired' }
  | { status: 'unknown' }
  | { status: 'failed'; error: string }
  | { status: 'verified'; campusId: number; campusName: string; treasury: string; cookie: string; cookieExp: number }

/**
 * Browser poll for a Treasury-only login (protocol section 7). Only the browser holding the
 * mc_treasury_login_pending token that started it may collect it ('unknown' otherwise). When
 * verified, the campus is checked again (exists, not archived, still resolves to the signer), then
 * verified → collected in one conditional UPDATE and only the winner gets the login token. A refused
 * login answers 'failed' with the reason, e.g. "This wallet isn't the Treasury for any campus."
 */
export async function pollTreasuryLogin(
  sid: string,
  browserToken: string | null | undefined,
  nowMs = Date.now(),
  repo: TreasuryAuthSessionRepo = sessions(),
  campusesForTreasury: (address: string) => Promise<number[]> = campusIdsForTreasury
): Promise<TreasuryLoginStatusResult> {
  if (!TREASURY_SID_PATTERN.test(sid)) return { status: 'expired' }
  const session = await repo.get(sid)
  if (!session) return { status: 'expired' }
  const owner = loginOwnerId(browserToken)
  if (session.purpose !== 'login' || !owner || !safeEqual(session.adminTokenHash, owner)) return { status: 'unknown' }
  if (session.status === 'collected') {
    return session.failure ? { status: 'failed', error: loginFailureMessage(session.failure) } : { status: 'expired' }
  }
  const expiresAt = Date.parse(session.expiresAt)
  if (session.status === 'verified') {
    if (nowMs > expiresAt + TREASURY_AUTH_PRUNE_GRACE_MS) return { status: 'expired' }
    // Every active campus whose resolved Treasury is the verified signer; none left → fail closed.
    let inScope: number[] = []
    try {
      inScope = await campusesForTreasury(session.treasury)
    } catch {
      inScope = []
    }
    if (inScope.length === 0) {
      const failure: TreasuryLoginFailure = 'no-campus'
      await repo.markFailed(sid, failure)
      return { status: 'failed', error: loginFailureMessage(failure) }
    }
    let campusName = ''
    try {
      const first = inScope.includes(session.campusId) ? session.campusId : inScope[0]
      campusName = (await getCatalogStore().getCampus(first)).name
    } catch {
      campusName = ''
    }
    const loginId = randomBytes(16).toString('hex')
    const signed = await signTreasuryLoginToken({ loginId, campusId: session.campusId, treasury: session.treasury }, Math.floor(nowMs / 1000))
    if (!signed) return { status: 'failed', error: TREASURY_LOGIN_NOT_CONFIGURED_MESSAGE }
    // Collect the approved challenge and record the login (L2, checked on every request, ended by
    // logout) in one transaction: if recording the login fails, the challenge stays verified and the
    // browser can poll again. The conditional UPDATE lets only one poll collect an approval.
    const db = await getTreasuryAuthDb()
    const collected = await db.transaction(async () => {
      if (!(await repo.markCollected(sid))) return false
      await new TreasuryLoginSessionRepo(db).create(loginId, session.treasury, signed.exp, nowMs, db)
      return true
    })
    if (!collected) return { status: 'expired' }
    return { status: 'verified', campusId: session.campusId, campusName, treasury: session.treasury, cookie: signed.token, cookieExp: signed.exp }
  }
  if (nowMs > expiresAt) return { status: 'expired' }
  return { status: 'pending', expiresAt }
}

/** 503 text when AUTH_SESSION_SECRET is missing, so no Treasury login can be issued. */
export const TREASURY_LOGIN_NOT_CONFIGURED_MESSAGE = 'Treasury sign-in is not configured on this server.'
export const TREASURY_LOGIN_CHOOSE_CAMPUS_MESSAGE = 'Choose a campus from the list.'

export interface TreasuryAuthCookiePayload {
  adminSessionId: string
  campusId: number
  treasury: string
  /** Seconds since the epoch. */
  exp: number
}

function cookieSignature(payloadB64: string): string {
  return createHmac('sha256', getSessionSecret()).update(`${COOKIE_PURPOSE}.${payloadB64}`).digest('base64url')
}

export function signTreasuryAuthCookie(payload: TreasuryAuthCookiePayload): string {
  const body = Buffer.from(
    JSON.stringify({ adminSessionId: payload.adminSessionId, campusId: payload.campusId, treasury: payload.treasury, exp: payload.exp })
  ).toString('base64url')
  return `${body}.${cookieSignature(body)}`
}

export type TreasuryCookieCheck =
  | { ok: true; payload: TreasuryAuthCookiePayload }
  | { ok: false; reason: 'missing' | 'malformed' | 'bad_signature' | 'expired' | 'other_session' | 'other_campus' | 'treasury_changed' }

/**
 * Valid only if: HMAC ok, not expired, adminSessionId == the current Google session, campusId ==
 * the request's campus, and treasury == the campus Treasury now (protocol section 5).
 */
export function verifyTreasuryAuthCookie(
  value: string | undefined | null,
  expect: { adminSessionId: string | null; campusId: number; currentTreasury: string | null; nowSec?: number }
): TreasuryCookieCheck {
  if (!value) return { ok: false, reason: 'missing' }
  const dot = value.indexOf('.')
  if (dot <= 0 || dot === value.length - 1) return { ok: false, reason: 'malformed' }
  const body = value.slice(0, dot)
  const sig = value.slice(dot + 1)
  if (!safeEqual(cookieSignature(body), sig)) return { ok: false, reason: 'bad_signature' }
  let payload: TreasuryAuthCookiePayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TreasuryAuthCookiePayload
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (
    !payload ||
    typeof payload.adminSessionId !== 'string' ||
    typeof payload.campusId !== 'number' ||
    typeof payload.treasury !== 'string' ||
    typeof payload.exp !== 'number'
  ) {
    return { ok: false, reason: 'malformed' }
  }
  const nowSec = expect.nowSec ?? Math.floor(Date.now() / 1000)
  if (payload.exp < nowSec) return { ok: false, reason: 'expired' }
  if (!expect.adminSessionId || !safeEqual(payload.adminSessionId, expect.adminSessionId)) return { ok: false, reason: 'other_session' }
  if (payload.campusId !== expect.campusId) return { ok: false, reason: 'other_campus' }
  if (!expect.currentTreasury || !safeEqual(payload.treasury, expect.currentTreasury)) return { ok: false, reason: 'treasury_changed' }
  return { ok: true, payload }
}

export function treasuryCookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge,
  }
}

export function setTreasuryAuthCookie(res: NextResponse, value: string): void {
  res.cookies.set(TREASURY_AUTH_COOKIE, value, treasuryCookieOptions(TREASURY_AUTH_COOKIE_TTL_SEC))
}

export interface TreasuryAuthState {
  campusId: number
  configured: boolean
  authorized: boolean
  treasury: string | null
  message: string | null
}

/** Treasury sign-in state of this request for a campus (used by the queue list and the gates). */
export async function treasuryAuthStateFor(request: NextRequest, campus: CampusTreasuryRef): Promise<TreasuryAuthState> {
  const current = treasuryAddressForCampus(campus)
  if (!current) {
    return { campusId: campus.id, configured: false, authorized: false, treasury: null, message: TREASURY_NOT_CONFIGURED_MESSAGE }
  }
  let authorized: boolean
  if (!hasGoogleAdminToken(request.headers, (name) => request.cookies.get(name)?.value) && request.cookies.get(TREASURY_LOGIN_COOKIE)?.value) {
    // Treasury-only login: it is itself the Treasury proof, for every campus whose resolved Treasury is the signer.
    const login = verifyTreasuryLoginCookieSync(request.cookies.get(TREASURY_LOGIN_COOKIE)?.value)
    const archived = Boolean((campus as { archivedAt?: string | null }).archivedAt)
    const inLoginScope = loginScopeTreasuryForCampus(campus as CampusTreasuryRef) === current
    authorized = !!login && safeEqual(login.treasury, current) && !archived && inLoginScope && (await treasuryLoginCoversCampus(login.loginId, login.treasury, campus.id))
  } else {
    // Google admin (unchanged): the mc_treasury_auth step-up bound to this Google session, campus and Treasury.
    authorized = verifyTreasuryAuthCookie(request.cookies.get(TREASURY_AUTH_COOKIE)?.value, {
      adminSessionId: adminSessionIdFromRequest(request),
      campusId: campus.id,
      currentTreasury: current,
    }).ok
  }
  return {
    campusId: campus.id,
    configured: true,
    authorized,
    treasury: current,
    message: authorized ? null : TREASURY_AUTH_REQUIRED_MESSAGE,
  }
}

/**
 * Gate for Approve and Record seal, after the Google admin session (401) and campus scope (403)
 * checks: MainNet → 409; campus Treasury not configured → 409; no valid mc_treasury_auth for this
 * campus → 403 "Sign in with Badge Manager iOS as the campus Treasury". Applies to every admin role.
 */
export async function requireTreasuryAuth(request: NextRequest, campus: CampusTreasuryRef): Promise<void> {
  assertTreasuryAuthNetwork()
  const state = await treasuryAuthStateFor(request, campus)
  if (!state.configured) throw new AcademicError(409, TREASURY_NOT_CONFIGURED_MESSAGE)
  if (!state.authorized) {
    throw new AcademicError(403, TREASURY_AUTH_REQUIRED_MESSAGE, { treasuryAuthRequired: true, campusId: campus.id })
  }
}

/** Treasury sign-in state of this request for a campus id (unscoped read; check campus scope first). */
export async function treasuryAuthStateForCampusId(request: NextRequest, campusId: number): Promise<TreasuryAuthState> {
  return treasuryAuthStateFor(request, await getCatalogStore().getCampus(campusId))
}

/** requireTreasuryAuth for a campus id (unscoped read; check campus scope first). */
export async function requireTreasuryAuthForCampusId(request: NextRequest, campusId: number): Promise<void> {
  assertTreasuryAuthNetwork()
  await requireTreasuryAuth(request, await getCatalogStore().getCampus(campusId))
}

/** Current resolved Treasury of a campus (campus row first, then env), for the callback check. */
export async function currentCampusTreasury(campusId: number): Promise<string | null> {
  try {
    return treasuryAddressForCampus(await getCatalogStore().getCampus(campusId))
  } catch {
    return null
  }
}
