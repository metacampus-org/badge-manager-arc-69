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
 *       mcbadgemanager://treasury-auth?v=1&sid=…&nonce=…&campus=…&treasury=…&network=testnet&callback=<origin>/api/auth/treasury/callback
 *  2. Badge Manager iOS signs "MX" ++ message bytes with the Treasury key (algosdk.signBytes format)
 *     and POSTs { v: 1, sid, nonce, address, signature } to the callback.
 *  3. The server checks the session, nonce, network, that the signer is the campus Treasury (still,
 *     at callback time) and the ed25519 signature (algosdk.verifyBytes), and marks it verified.
 *  4. The browser polls GET /api/auth/treasury/status?sid=… with the same Google session and gets
 *     the httpOnly mc_treasury_auth cookie { adminSessionId, campusId, treasury, exp } (15 minutes).
 *
 * The cookie is valid only for the same Google session, the same campus and while that campus still
 * has the same Treasury address. The app never holds keys, signs or submits. TestNet only.
 *
 * Storage is an in-memory Map on globalThis (as in lib/mc-wallet-auth.ts): fine for next dev /
 * next start on one machine, NOT for multi-instance serverless.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'
import algosdk from 'algosdk'
import type { NextRequest, NextResponse } from 'next/server'
import { AcademicError } from './academic-structure'
import { ADMIN_COOKIE_NAME, ADMIN_TOKEN_HEADER } from './admin-session-token'
import { getConfiguredNetwork } from './algorand-network'
import { MAINNET_BLOCKED_MESSAGE, isMainnetLike } from './issuance-network'
import { getSessionSecret, shortSid } from './mc-wallet-auth'
import { getCatalogStore } from './storage'
import { treasuryAddressForCampus, type CampusTreasuryRef } from './treasury'
import {
  SIGNER_NOT_TREASURY_MESSAGE,
  TREASURY_AUTH_COOKIE,
  TREASURY_AUTH_REQUIRED_MESSAGE,
  TREASURY_NOT_CONFIGURED_MESSAGE,
} from './treasury-messages'

export { SIGNER_NOT_TREASURY_MESSAGE, TREASURY_AUTH_COOKIE, TREASURY_AUTH_REQUIRED_MESSAGE } from './treasury-messages'

export const TREASURY_AUTH_PROTOCOL_VERSION = 1
export const TREASURY_AUTH_SESSION_TTL_MS = 5 * 60 * 1000
export const TREASURY_AUTH_COOKIE_TTL_SEC = 15 * 60
export const TREASURY_AUTH_NETWORK = 'testnet'
export const TREASURY_AUTH_DEEP_LINK_BASE = 'mcbadgemanager://treasury-auth'
export const TREASURY_AUTH_CALLBACK_PATH = '/api/auth/treasury/callback'
const COOKIE_PURPOSE = 'mc-treasury-auth-v1'

export type TreasuryAuthStatus = 'pending' | 'verified'

export interface TreasuryAuthSession {
  sid: string
  nonce: string
  campusId: number
  treasury: string
  origin: string
  adminSessionId: string
  createdAt: number
  expiresAt: number
  status: TreasuryAuthStatus
}

type Store = Map<string, TreasuryAuthSession>
const globalStore = globalThis as unknown as { __mcTreasuryAuthSessions?: Store }
function store(): Store {
  if (!globalStore.__mcTreasuryAuthSessions) globalStore.__mcTreasuryAuthSessions = new Map()
  return globalStore.__mcTreasuryAuthSessions
}

function prune(now = Date.now()) {
  for (const [sid, s] of store()) {
    // Keep verified sessions a little past expiry so the browser can still collect its cookie.
    if (now > s.expiresAt + (s.status === 'verified' ? 60_000 : 0)) store().delete(sid)
  }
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

/** The exact UTF-8 text Badge Manager iOS signs (protocol section 2). "\n" separators, no trailing newline. */
export function buildTreasuryAuthMessage(origin: string, campusId: number, treasury: string, sid: string, nonce: string): string {
  return [
    `metaCAMPUS Treasury sign-in v${TREASURY_AUTH_PROTOCOL_VERSION}`,
    `origin: ${origin}`,
    `campus: ${campusId}`,
    `treasury: ${treasury}`,
    `network: ${TREASURY_AUTH_NETWORK}`,
    `session: ${sid}`,
    `nonce: ${nonce}`,
  ].join('\n')
}

/** mcbadgemanager://treasury-auth?v=1&sid=…&nonce=…&campus=…&treasury=…&network=testnet&callback=… (values URL-encoded). */
export function buildTreasuryAuthDeepLink(s: Pick<TreasuryAuthSession, 'sid' | 'nonce' | 'campusId' | 'treasury' | 'origin'>): string {
  const params = new URLSearchParams({
    v: String(TREASURY_AUTH_PROTOCOL_VERSION),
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
 * Google admin session and campus scope. Treasury unresolved → 409; MainNet → 409.
 */
export function beginTreasuryAuth(input: {
  campus: CampusTreasuryRef
  adminSessionId: string
  origin: string
  network?: string
}): TreasuryChallenge {
  assertTreasuryAuthNetwork(input.network)
  const treasury = treasuryAddressForCampus(input.campus)
  if (!treasury) throw new AcademicError(409, TREASURY_NOT_CONFIGURED_MESSAGE)
  prune()
  const now = Date.now()
  const session: TreasuryAuthSession = {
    sid: randomBytes(16).toString('hex'),
    nonce: randomBytes(24).toString('hex'),
    campusId: input.campus.id,
    treasury,
    origin: new URL(input.origin).origin,
    adminSessionId: input.adminSessionId,
    createdAt: now,
    expiresAt: now + TREASURY_AUTH_SESSION_TTL_MS,
    status: 'pending',
  }
  store().set(session.sid, session)
  const deepLink = buildTreasuryAuthDeepLink(session)
  return {
    sid: session.sid,
    nonce: session.nonce,
    campusId: session.campusId,
    treasury,
    expiresAt: session.expiresAt,
    deepLink,
    qr: deepLink,
    callback: `${session.origin}${TREASURY_AUTH_CALLBACK_PATH}`,
  }
}

/** Test hook: read a pending session (never exposed over HTTP). */
export function getTreasuryAuthSession(sid: string): TreasuryAuthSession | undefined {
  return store().get(sid)
}

export type TreasuryCallbackBody = {
  v?: unknown
  sid?: unknown
  nonce?: unknown
  address?: unknown
  signature?: unknown
}

export type TreasuryCallbackResult = { ok: true; sid: string } | { ok: false; status: number; error: string }

function decodeSignature(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 64 ? new Uint8Array(bytes) : null
}

/**
 * Validate the callback from Badge Manager iOS (protocol section 4), in this order: v == 1; session
 * exists and not expired (410) and not used (409); nonce (401, constant time); network not MainNet
 * (409); address == session Treasury == the campus Treasury now (403); ed25519 signature over
 * "MX" ++ message (401). currentTreasury resolves the campus Treasury at callback time.
 */
export async function handleTreasuryCallback(
  body: TreasuryCallbackBody,
  currentTreasury: (campusId: number) => Promise<string | null>,
  network: string = getConfiguredNetwork() || TREASURY_AUTH_NETWORK
): Promise<TreasuryCallbackResult> {
  if (body.v !== TREASURY_AUTH_PROTOCOL_VERSION && body.v !== String(TREASURY_AUTH_PROTOCOL_VERSION)) {
    return { ok: false, status: 400, error: 'Unsupported protocol version' }
  }
  if (typeof body.sid !== 'string' || !body.sid || typeof body.nonce !== 'string' || !body.nonce) {
    return { ok: false, status: 400, error: 'sid and nonce required' }
  }
  prune()
  const session = store().get(body.sid)
  if (!session || Date.now() > session.expiresAt) {
    return { ok: false, status: 410, error: 'Treasury sign-in request expired. Scan a new QR.' }
  }
  if (session.status !== 'pending') return { ok: false, status: 409, error: 'Treasury sign-in request already used' }
  if (!safeEqual(session.nonce, body.nonce)) return { ok: false, status: 401, error: 'Nonce mismatch' }
  if (isMainnetLike(network)) return { ok: false, status: 409, error: MAINNET_BLOCKED_MESSAGE }
  if (typeof body.address !== 'string' || !body.address) {
    return { ok: false, status: 400, error: 'address required' }
  }
  const current = await currentTreasury(session.campusId)
  if (!current) return { ok: false, status: 409, error: TREASURY_NOT_CONFIGURED_MESSAGE }
  if (!safeEqual(body.address, session.treasury) || !safeEqual(body.address, current)) {
    return { ok: false, status: 403, error: SIGNER_NOT_TREASURY_MESSAGE }
  }
  const signature = decodeSignature(body.signature)
  const message = new TextEncoder().encode(
    buildTreasuryAuthMessage(session.origin, session.campusId, session.treasury, session.sid, session.nonce)
  )
  let valid = false
  try {
    valid = !!signature && algosdk.verifyBytes(message, signature, body.address)
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, status: 401, error: 'Invalid Treasury signature' }
  session.status = 'verified'
  return { ok: true, sid: session.sid }
}

export type TreasuryStatusResult =
  | { status: 'pending'; expiresAt: number }
  | { status: 'expired' }
  | { status: 'unknown' }
  | { status: 'verified'; campusId: number; treasury: string; cookie: string; cookieExp: number }

/**
 * Browser poll (protocol section 5). Only the Google admin session that started the sign-in may
 * collect it ('unknown' otherwise). When verified, returns the signed cookie value once and ends the
 * session.
 */
export function pollTreasuryAuth(sid: string, adminSessionId: string | null, nowMs = Date.now()): TreasuryStatusResult {
  prune(nowMs)
  const session = store().get(sid)
  if (!session) return { status: 'expired' }
  if (!adminSessionId || !safeEqual(session.adminSessionId, adminSessionId)) return { status: 'unknown' }
  if (session.status === 'verified') {
    store().delete(sid)
    const exp = Math.floor(nowMs / 1000) + TREASURY_AUTH_COOKIE_TTL_SEC
    return {
      status: 'verified',
      campusId: session.campusId,
      treasury: session.treasury,
      cookie: signTreasuryAuthCookie({ adminSessionId, campusId: session.campusId, treasury: session.treasury, exp }),
      cookieExp: exp,
    }
  }
  if (nowMs > session.expiresAt) {
    store().delete(sid)
    return { status: 'expired' }
  }
  return { status: 'pending', expiresAt: session.expiresAt }
}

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
export function treasuryAuthStateFor(request: NextRequest, campus: CampusTreasuryRef): TreasuryAuthState {
  const current = treasuryAddressForCampus(campus)
  if (!current) {
    return { campusId: campus.id, configured: false, authorized: false, treasury: null, message: TREASURY_NOT_CONFIGURED_MESSAGE }
  }
  const check = verifyTreasuryAuthCookie(request.cookies.get(TREASURY_AUTH_COOKIE)?.value, {
    adminSessionId: adminSessionIdFromRequest(request),
    campusId: campus.id,
    currentTreasury: current,
  })
  return {
    campusId: campus.id,
    configured: true,
    authorized: check.ok,
    treasury: current,
    message: check.ok ? null : TREASURY_AUTH_REQUIRED_MESSAGE,
  }
}

/**
 * Gate for Approve and Record seal, after the Google admin session (401) and campus scope (403)
 * checks: MainNet → 409; campus Treasury not configured → 409; no valid mc_treasury_auth for this
 * campus → 403 "Sign in with Badge Manager iOS as the campus Treasury". Applies to every admin role.
 */
export function requireTreasuryAuth(request: NextRequest, campus: CampusTreasuryRef): void {
  assertTreasuryAuthNetwork()
  const state = treasuryAuthStateFor(request, campus)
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
  requireTreasuryAuth(request, await getCatalogStore().getCampus(campusId))
}

/** Current resolved Treasury of a campus (campus row first, then env), for the callback check. */
export async function currentCampusTreasury(campusId: number): Promise<string | null> {
  try {
    return treasuryAddressForCampus(await getCatalogStore().getCampus(campusId))
  } catch {
    return null
  }
}
