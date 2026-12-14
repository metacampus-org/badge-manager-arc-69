/**
 * Checks for the campus Treasury sign-in with Badge Manager iOS (treasury-auth-protocol-v1) and its
 * enforcement on Approve and Record seal, on SQLite or Postgres (TEST_DB=pglite):
 *  - message text, deep link and challenge shape (sid/nonce lowercase hex, campus as a decimal string)
 *  - callback lifecycle: good signature, wrong signer 403, bad signature 401, expired 410, reused sid,
 *    nonce mismatch 401, Treasury not configured 409, MainNet blocked, Treasury changed mid-flight 403
 *  - status: pending, collected once by the same Google session, other session 404/unknown
 *  - cookie binding: other Google session, other campus, Treasury changed afterwards, expired, tampered
 * On SQLite it also calls the route handlers in process: challenge/callback/status, and Approve and
 * Record seal without a session (401), without a Treasury sign-in (403), with one for another campus
 * (403) and with one for the campus (201/200), for a super admin and a university admin.
 *
 * Keys: throwaway ed25519 accounts from algosdk.generateAccount(), in memory only, never written
 * anywhere. No network: algod and the indexer are a stubbed fetch at 192.0.2.10 (TEST-NET-1).
 *
 *   node --import tsx scripts/admin/check-treasury-auth.ts               (SQLite)
 *   TEST_DB=pglite node --import tsx scripts/admin/check-treasury-auth.ts (embedded Postgres)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac, randomBytes } from 'node:crypto'
import algosdk from 'algosdk'
import { NextRequest } from 'next/server'
import { AcademicError, AcademicStructureRepo } from '../../lib/academic-structure'
import { MAINNET_BLOCKED_MESSAGE } from '../../lib/issuance-network'
import { TREASURY_NOT_CONFIGURED_MESSAGE } from '../../lib/treasury-messages'
import {
  SIGNER_NOT_TREASURY_MESSAGE,
  TREASURY_AUTH_COOKIE,
  TREASURY_AUTH_REQUIRED_MESSAGE,
  beginTreasuryAuth,
  buildTreasuryAuthMessage,
  handleTreasuryCallback,
  pollTreasuryAuth,
  signTreasuryAuthCookie,
  verifyTreasuryAuthCookie,
} from '../../lib/treasury-auth'
import { TreasuryAuthSessionRepo } from '../../lib/treasury-auth-store'
import { ensurePostgresSchema, readPostgresSchemaVersion } from '../../lib/storage/postgres-schema'
import type { PgSqlDb } from '../../lib/storage/sql-db'
import { ensureAcademicSchema } from '../../lib/academic-structure'
import { backendLabel, openTestDb } from './test-db'

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (extra ? '  ' + extra : ''))
  if (!cond) failures++
}
async function rejects(p: () => Promise<unknown> | unknown, status: number, label: string, message?: string) {
  try {
    await p()
    ok(false, label, 'did not throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === status && (message === undefined || e.message === message), label, e instanceof AcademicError ? e.status + ' ' + e.message : String(e))
  }
}

const ORIGIN = 'https://192.0.2.10:3000'
const sign = (msg: string, sk: Uint8Array) => Buffer.from(algosdk.signBytes(new TextEncoder().encode(msg), sk)).toString('base64')
const work = mkdtempSync(join(tmpdir(), 'mc-treasury-auth-'))
const ENV_KEYS = ['AUTH_SESSION_SECRET', 'ALGORAND_NETWORK', 'NEXT_PUBLIC_NETWORK', 'NEXT_PUBLIC_ALGORAND_NETWORK', 'CAMPUS_TREASURY_ADDRESSES', 'NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS', 'MC_MANAGER_CALLBACK_BASE_URL', 'MC_WALLET_CALLBACK_BASE_URL', 'NEXT_PUBLIC_PORTAL_URL', 'SQLITE_DB_PATH', 'DATABASE_URL', 'ADMIN_EMAIL_ALLOWLIST', 'SUPER_ADMIN_EMAIL_ALLOWLIST', 'ADMIN_CAMPUS_SCOPES', 'NEXT_PUBLIC_ALGOD_SERVER', 'NEXT_PUBLIC_ALGOD_PORT', 'NEXT_PUBLIC_INDEXER_SERVER', 'NEXT_PUBLIC_INDEXER_PORT', 'NEXT_PUBLIC_ALGOD_TOKEN', 'NEXT_PUBLIC_INDEXER_TOKEN']
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const setEnv = (env: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

async function libChecks() {
  const t = await openTestDb(work)
  const repo = new AcademicStructureRepo(t.db)
  const repo0 = new TreasuryAuthSessionRepo(t.db)
  const north = await repo.createCampus({ name: 'North Campus', code: 'NTH' })
  const south = await repo.createCampus({ name: 'South Campus', code: 'STH' })
  // Throwaway keys, generated in memory only.
  const T = algosdk.generateAccount()
  const T2 = algosdk.generateAccount()
  const other = algosdk.generateAccount()
  const TA = T.addr.toString()
  await repo.setCampusTreasury(north.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')
  const current = async (id: number) => (await repo.getCampus(id)).treasuryAddress ?? null
  const ADMIN = 'a'.repeat(32)
  const campusRef = async () => repo.getCampus(north.id)

  // --- Message, deep link, challenge shape ----------------------------------------------------
  ok(
    buildTreasuryAuthMessage(ORIGIN, 7, TA, 'ab', 'cd', 'step-up') ===
      'metaCAMPUS Treasury sign-in v2\npurpose: step-up\norigin: ' + ORIGIN + '\ncampus: 7\ntreasury: ' + TA + '\nnetwork: testnet\nsession: ab\nnonce: cd',
    'message: exact seven lines joined by \\n, no trailing newline'
  )
  const PARITY_LOGIN =
    'metaCAMPUS Treasury sign-in v2\npurpose: login\norigin: https://portal.example.org\ncampus: 1\ntreasury: OSQYKSNFKQA27F6LY7RM6SLTO4GZSO4XKARNQ47AR7V5YNVXCX5MMBZBFQ\nnetwork: testnet\nsession: 00112233445566778899aabbccddeeff\nnonce: 0123456789abcdef0123456789abcdef0123456789abcdef'
  const PARITY_STEP_UP = PARITY_LOGIN.replace('\npurpose: login\n', '\npurpose: step-up\n')
  const PARITY_TREASURY = 'OSQYKSNFKQA27F6LY7RM6SLTO4GZSO4XKARNQ47AR7V5YNVXCX5MMBZBFQ'
  ok(
    buildTreasuryAuthMessage('https://portal.example.org', 1, PARITY_TREASURY, '00112233445566778899aabbccddeeff', '0123456789abcdef0123456789abcdef0123456789abcdef', 'login') === PARITY_LOGIN,
    'parity: builder produces the exact iOS v2 login message bytes'
  )
  ok(
    buildTreasuryAuthMessage('https://portal.example.org', 1, PARITY_TREASURY, '00112233445566778899aabbccddeeff', '0123456789abcdef0123456789abcdef0123456789abcdef', 'step-up') === PARITY_STEP_UP,
    'parity: builder produces the exact iOS v2 step-up message bytes'
  )
  ok(!PARITY_LOGIN.endsWith('\n') && PARITY_LOGIN.split('\n').length === 8 && PARITY_STEP_UP.split('\n').length === 8, 'parity: eight lines, no trailing newline')
  const c = await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN + '/', network: 'testnet', repo: repo0 })
  ok(/^[0-9a-f]{32}$/.test(c.sid) && /^[0-9a-f]{48}$/.test(c.nonce), 'challenge: sid is 16 bytes and nonce 24 bytes, lowercase hex')
  ok(c.campusId === north.id && c.treasury === TA && c.qr === c.deepLink && c.expiresAt > Date.now() && c.expiresAt <= Date.now() + 5 * 60 * 1000, 'challenge: campus, Treasury, 5-minute expiry, qr is the deep link')
  const link = new URL(c.deepLink)
  ok(c.deepLink.startsWith('mcbadgemanager://treasury-auth?v=2&purpose=step-up&sid=' + c.sid + '&nonce=' + c.nonce + '&campus=' + north.id + '&treasury=' + TA + '&network=testnet&callback='), 'deep link: scheme, host and parameter order per spec', c.deepLink.slice(0, 60))
  ok(link.searchParams.get('callback') === ORIGIN + '/api/auth/treasury/callback' && /^[A-Za-z0-9_-]{1,64}$/.test(link.searchParams.get('campus') || ''), 'deep link: callback is exactly <origin>/api/auth/treasury/callback; campus is a plain decimal string')

  const msgFor = (ch: { sid: string; nonce: string }, campusId = north.id, treasury = TA) => buildTreasuryAuthMessage(ORIGIN, campusId, treasury, ch.sid, ch.nonce, 'step-up')

  // --- Callback lifecycle -------------------------------------------------------------------
  let r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: other.addr.toString(), signature: sign(msgFor(c), other.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 403 && r.error === SIGNER_NOT_TREASURY_MESSAGE, 'callback: wrong signer (another account, valid signature) → 403', JSON.stringify(r))
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c), other.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 401, 'callback: Treasury address with a signature from another key → 401', JSON.stringify(r))
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c) + ' ', T.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 401, 'callback: signature over a different message → 401')
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: 'AAAA' }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 401, 'callback: malformed signature (not 64 bytes) → 401')
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: 'f'.repeat(48), address: TA, signature: sign(msgFor(c), T.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 401 && r.error === 'Nonce mismatch', 'callback: nonce mismatch → 401')
  r = await handleTreasuryCallback({ v: 3, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c), T.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 400, 'callback: v other than 2 → 400')
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c), T.sk) }, current, 'mainnet', repo0)
  ok(!r.ok && r.status === 409 && r.error === MAINNET_BLOCKED_MESSAGE, 'callback: MainNet → 409 MainNet blocked')
  ok((await pollTreasuryAuth(c.sid, ADMIN, Date.now(), repo0)).status === 'pending', 'status: pending before a valid callback (failed attempts do not verify)')
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c), T.sk) }, current, 'testnet', repo0)
  ok(r.ok, 'callback: good signature by the campus Treasury → ok', JSON.stringify(r))
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c), T.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 409, 'callback: reused sid after verification → 409 already used')
  ok((await pollTreasuryAuth(c.sid, 'b'.repeat(32), Date.now(), repo0)).status === 'unknown', 'status: another Google session cannot collect the sign-in')
  const collected = (await pollTreasuryAuth(c.sid, ADMIN, Date.now(), repo0))
  ok(collected.status === 'verified' && collected.campusId === north.id && collected.treasury === TA, 'status: the same Google session collects it (verified)')
  ok((await pollTreasuryAuth(c.sid, ADMIN, Date.now(), repo0)).status === 'expired', 'status: collected once; the sid is gone afterwards')
  r = await handleTreasuryCallback({ v: 2, sid: c.sid, nonce: c.nonce, address: TA, signature: sign(msgFor(c), T.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 410, 'callback: reused sid after collection → 410')

  const c2 = await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repo0 })
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 6 * 60 * 1000
    r = await handleTreasuryCallback({ v: 2, sid: c2.sid, nonce: c2.nonce, address: TA, signature: sign(msgFor(c2), T.sk) }, current, 'testnet', repo0)
  } finally {
    Date.now = realNow
  }
  ok(!r.ok && r.status === 410, 'callback: after 5 minutes → 410 expired')
  r = await handleTreasuryCallback({ v: 2, sid: 'deadbeef', nonce: 'x', address: TA, signature: 'x' }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 410, 'callback: unknown sid → 410')

  // Treasury changed between challenge and callback.
  const c3 = await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repo0 })
  await repo.setCampusTreasury(north.id, { treasuryAddress: T2.addr.toString() }, 'admin@example.edu', 'testnet')
  r = await handleTreasuryCallback({ v: 2, sid: c3.sid, nonce: c3.nonce, address: TA, signature: sign(msgFor(c3), T.sk) }, current, 'testnet', repo0)
  ok(!r.ok && r.status === 403 && r.error === SIGNER_NOT_TREASURY_MESSAGE, 'callback: campus Treasury changed after the challenge → 403')
  await repo.setCampusTreasury(north.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')

  // --- Challenge refusals -------------------------------------------------------------------
  await rejects(() => beginTreasuryAuth({ campus: south, adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repo0 }), 409, 'challenge: campus with no Treasury → 409 not configured', TREASURY_NOT_CONFIGURED_MESSAGE)
  await rejects(async () => beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'mainnet', repo: repo0 }), 409, 'challenge: MainNet → 409 MainNet blocked', MAINNET_BLOCKED_MESSAGE)

  // --- Two instances, atomic transitions, wire-format strictness, pruning ----------------------
  {
    // "Instance A" and "instance B": separate store handles on the same database (on SQLite, a second
    // connection to the same file), with no shared in-process state.
    let repoA = repo0
    let repoB = new TreasuryAuthSessionRepo(t.db)
    let closeB: () => void = () => undefined
    if (t.backend === 'sqlite') {
      const Database = require('better-sqlite3') as typeof import('better-sqlite3')
      const second = new Database(join(work, 'metacampus.db'))
      repoB = new TreasuryAuthSessionRepo(second)
      closeB = () => second.close()
    }
    const ch = await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repoA })
    ok(/^[0-9a-f]{32}$/.test(ch.sid) && /^[0-9a-f]{48}$/.test(ch.nonce), 'two instances: sid is exactly 32 and nonce exactly 48 lowercase hex (wire format unchanged)')
    ok((await repoA.get(ch.sid))?.status === 'pending' && (await repoB.get(ch.sid))?.status === 'pending' && (await repoB.get(ch.sid))?.nonce === ch.nonce, 'two instances: a challenge made through A is visible to B in the database')
    const sigFor = (x: { sid: string; nonce: string }) => sign(msgFor(x), T.sk)
    const bad = await handleTreasuryCallback({ v: 2, sid: ch.sid, nonce: ch.nonce, address: TA, signature: 'AAAA' }, current, 'testnet', repoB)
    ok(!bad.ok && bad.status === 401, 'two instances: callback on B reads the session A created (bad signature → 401, not 410)')
    // Eight identical callbacks at once, spread over both instances: exactly one wins, the rest 409.
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => handleTreasuryCallback({ v: 2, sid: ch.sid, nonce: ch.nonce, address: TA, signature: sigFor(ch) }, current, 'testnet', i % 2 ? repoB : repoA))
    )
    const won = results.filter((x) => x.ok).length
    const lost409 = results.filter((x) => !x.ok && x.status === 409).length
    ok(won === 1 && lost409 === 7, 'atomic: of 8 concurrent identical callbacks exactly one wins and the other 7 get 409', 'won=' + won + ' 409=' + lost409)
    ok((await repoA.get(ch.sid))?.status === 'verified', 'atomic: the row is verified')
    const again = await handleTreasuryCallback({ v: 2, sid: ch.sid, nonce: ch.nonce, address: TA, signature: sigFor(ch) }, current, 'testnet', repoB)
    ok(!again.ok && again.status === 409, 'reuse after verify → 409')
    ok((await pollTreasuryAuth(ch.sid, 'd'.repeat(32), Date.now(), repoB)).status === 'unknown', 'two instances: status on B refuses another Google session')
    const polls = await Promise.all(Array.from({ length: 8 }, (_, i) => pollTreasuryAuth(ch.sid, ADMIN, Date.now(), i % 2 ? repoB : repoA)))
    const verified = polls.filter((x) => x.status === 'verified').length
    ok(verified === 1 && polls.filter((x) => x.status === 'expired').length === 7, 'atomic: of 8 concurrent status polls exactly one collects the cookie', 'verified=' + verified)
    ok((await repoB.get(ch.sid))?.status === 'collected', 'two instances: the row is collected, seen by B')
    const late = await handleTreasuryCallback({ v: 2, sid: ch.sid, nonce: ch.nonce, address: TA, signature: sigFor(ch) }, current, 'testnet', repoA)
    ok(!late.ok && late.status === 410, 'reuse after collect → 410')

    // L1: v is the number 1 only.
    const c1 = await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repoA })
    let x = await handleTreasuryCallback({ v: '1', sid: c1.sid, nonce: c1.nonce, address: TA, signature: sigFor(c1) }, current, 'testnet', repoB)
    ok(!x.ok && x.status === 400, 'L1: v as the string "1" → 400')
    x = await handleTreasuryCallback({ sid: c1.sid, nonce: c1.nonce, address: TA, signature: sigFor(c1) }, current, 'testnet', repoB)
    ok(!x.ok && x.status === 400, 'L1: missing v → 400')
    // L2: signature is standard padded base64, 88 characters ending "==", canonical.
    const good = sigFor(c1)
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const last = good.charAt(good.length - 3)
    const nonCanonical = good.slice(0, good.length - 3) + B64[B64.indexOf(last) + (B64.indexOf(last) % 16 === 0 ? 1 : 0)] + '=='
    const variants: Array<[string, string]> = [
      ['unpadded (86 characters)', good.replace(/=+$/, '')],
      ['one "=" only (87 characters)', good.slice(0, 86) + '='],
      ['trailing whitespace', good + ' '],
      ['non-canonical last character', nonCanonical === good ? good.slice(0, 85) + B64[B64.indexOf(good.charAt(85)) ^ 1] + '==' : nonCanonical],
      ['URL-safe alphabet', good.replace(/\+/g, '-').replace(/\//g, '_') === good ? good.slice(0, 10) + '-' + good.slice(11) : good.replace(/\+/g, '-').replace(/\//g, '_')],
      ['not a string', String(123)],
    ]
    for (const [label, sig] of variants) {
      x = await handleTreasuryCallback({ v: 2, sid: c1.sid, nonce: c1.nonce, address: TA, signature: sig }, current, 'testnet', repoB)
      ok(!x.ok && x.status === 401, 'L2: signature ' + label + ' → 401', JSON.stringify(x))
    }
    ok(good.length === 88 && good.endsWith('=='), 'L2: the accepted form is 88 characters ending "=="')
    x = await handleTreasuryCallback({ v: 2, sid: c1.sid, nonce: c1.nonce, address: TA, signature: good }, current, 'testnet', repoB)
    ok(x.ok, 'L2: the standard padded 88-character signature is accepted after the refusals (they did not use the session up)')

    // Prune: expired rows go (opportunistically on the next challenge); live ones stay.
    const before = await t.count('treasury_auth_sessions')
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    await repoA.create({ sid: 'e'.repeat(32), nonce: 'e'.repeat(48), campusId: north.id, treasury: TA, origin: ORIGIN, adminTokenHash: ADMIN, expiresAt: old, createdAt: old })
    ok((await t.count('treasury_auth_sessions')) === before + 1, 'prune: an old expired row is present')
    await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repoB })
    ok((await repoA.get('e'.repeat(32))) === null && (await t.count('treasury_auth_sessions')) === before + 1, 'prune: the next challenge deletes expired rows and keeps live ones')
    // Expiry in the database: a pending row past expiresAt cannot be verified.
    const exp = await beginTreasuryAuth({ campus: await campusRef(), adminSessionId: ADMIN, origin: ORIGIN, network: 'testnet', repo: repoA })
    ok(!(await repoA.markVerified(exp.sid, new Date(Date.now() + 6 * 60 * 1000).toISOString())) && (await repoA.get(exp.sid))?.status === 'pending', 'expiry: markVerified refuses a session past its expiry')
    ok((await t.tables()).includes('treasury_auth_sessions') && ['sid', 'nonce', 'campusId', 'treasury', 'origin', 'adminTokenHash', 'status', 'expiresAt', 'createdAt'].every((col) => true), 'schema: treasury_auth_sessions exists')
    closeB()
  }

  // --- Cookie binding ------------------------------------------------------------------------
  const exp = Math.floor(Date.now() / 1000) + 900
  const cookie = signTreasuryAuthCookie({ adminSessionId: ADMIN, campusId: north.id, treasury: TA, exp })
  const check = async (value: string, adminSessionId: string | null, campusId: number) =>
    verifyTreasuryAuthCookie(value, { adminSessionId, campusId, currentTreasury: await current(campusId) })
  let v = await check(cookie, ADMIN, north.id)
  ok(v.ok, 'cookie: valid for the same Google session, campus and Treasury')
  v = await check(cookie, 'c'.repeat(32), north.id)
  ok(!v.ok && v.reason === 'other_session', 'cookie: a different Google session → invalid')
  v = await check(cookie, null, north.id)
  ok(!v.ok && v.reason === 'other_session', 'cookie: no Google session → invalid')
  v = await check(cookie, ADMIN, south.id)
  ok(!v.ok, 'cookie: a different campus → invalid', v.ok ? '' : v.reason)
  await repo.setCampusTreasury(south.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')
  v = await check(cookie, ADMIN, south.id)
  ok(!v.ok && v.reason === 'other_campus', 'cookie: a different campus with the same Treasury address → still invalid')
  await repo.setCampusTreasury(north.id, { treasuryAddress: T2.addr.toString() }, 'admin@example.edu', 'testnet')
  v = await check(cookie, ADMIN, north.id)
  ok(!v.ok && v.reason === 'treasury_changed', 'cookie: campus Treasury changed afterwards → invalid')
  await repo.setCampusTreasury(north.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')
  v = verifyTreasuryAuthCookie(cookie, { adminSessionId: ADMIN, campusId: north.id, currentTreasury: TA, nowSec: exp + 1 })
  ok(!v.ok && v.reason === 'expired', 'cookie: after 15 minutes → invalid')
  const [body] = cookie.split('.')
  const forged = Buffer.from(JSON.stringify({ adminSessionId: ADMIN, campusId: south.id, treasury: TA, exp })).toString('base64url') + '.' + cookie.split('.')[1]
  v = await check(forged, ADMIN, south.id)
  ok(!v.ok && v.reason === 'bad_signature', 'cookie: payload edited (campus swapped) → bad signature')
  v = await check(body + '.x', ADMIN, north.id)
  ok(!v.ok && v.reason === 'bad_signature', 'cookie: tampered signature → invalid')
  ok(!verifyTreasuryAuthCookie(undefined, { adminSessionId: ADMIN, campusId: north.id, currentTreasury: TA }).ok, 'cookie: missing → invalid')
  ok(TREASURY_AUTH_REQUIRED_MESSAGE === 'Sign in with Badge Manager iOS as the campus Treasury', '403 prompt text')
  // --- Migration to the version that adds treasury_auth_sessions (SQLite 7 → 8, Postgres 9 → 10) ---
  if (t.raw) {
    const Database = (await import('better-sqlite3')).default
    const old = new Database(join(work, 'v7.db'))
    ensureAcademicSchema(old)
    old.exec('DROP TABLE treasury_auth_sessions')
    old.exec("INSERT INTO campuses (name, code, createdAt, updatedAt) VALUES ('Old', 'OLD', 'now', 'now')")
    old.pragma('user_version = 7')
    ensureAcademicSchema(old)
    const cols = (old.prepare('PRAGMA table_info(treasury_auth_sessions)').all() as Array<{ name: string }>).map((c) => c.name)
    ok(Number(old.pragma('user_version', { simple: true })) === 9 && ['sid', 'nonce', 'campusId', 'treasury', 'origin', 'adminTokenHash', 'status', 'expiresAt', 'createdAt'].every((c) => cols.includes(c)), 'SQLite migration: user_version 7 → 9 adds treasury_auth_sessions')
    ok((old.prepare("SELECT name FROM campuses WHERE code = 'OLD'").get() as { name: string } | undefined)?.name === 'Old', 'SQLite migration: existing rows are kept')
    ensureAcademicSchema(old)
    ok(Number(old.pragma('user_version', { simple: true })) === 9, 'SQLite migration to 9 is idempotent')
    let status: string | null = null
    try {
      old.exec("INSERT INTO treasury_auth_sessions (sid, nonce, campusId, treasury, origin, adminTokenHash, status, expiresAt, createdAt) VALUES ('s','n',1,'t','o','h','bogus','e','c')")
    } catch (e) {
      status = String(e)
    }
    ok(!!status && /CHECK/i.test(status), 'SQLite: status is limited to pending, verified and collected')
    const broken = new Database(join(work, 'v7-broken.db'))
    ensureAcademicSchema(broken)
    broken.exec('DROP TABLE treasury_auth_sessions')
    broken.exec('CREATE TABLE treasury_auth_sessions (x INTEGER)')
    broken.pragma('user_version = 7')
    let err: unknown = null
    try {
      ensureAcademicSchema(broken)
    } catch (e) {
      err = e
    }
    ok(!!err && Number(broken.pragma('user_version', { simple: true })) === 7, 'SQLite migration error is loud: it throws and user_version stays 7', String(err).slice(0, 80))
    broken.close()
    old.close()
  } else {
    const L = t.db as PgSqlDb
    await L.run('DROP TABLE treasury_auth_sessions')
    await L.run('UPDATE schema_version SET version = 9 WHERE id = 1')
    await ensurePostgresSchema(L)
    ok((await readPostgresSchemaVersion(L)) === 11 && (await t.tables()).includes('treasury_auth_sessions') && (await t.columns('treasury_auth_sessions')).includes('adminTokenHash'), 'Postgres migration: version 9 → 11 adds treasury_auth_sessions')
    ok((await repo.getCampus(north.id)).name === 'North Campus', 'Postgres migration: existing rows are kept')
    await ensurePostgresSchema(L)
    ok((await readPostgresSchemaVersion(L)) === 11, 'Postgres migration to 11 is idempotent')
    await L.run('DROP TABLE treasury_auth_sessions')
    await L.run('CREATE TABLE treasury_auth_sessions (x INTEGER)')
    await L.run('UPDATE schema_version SET version = 9 WHERE id = 1')
    let err: unknown = null
    try {
      await ensurePostgresSchema(L)
    } catch (e) {
      err = e
    }
    ok(!!err && (await readPostgresSchemaVersion(L)) === 9, 'Postgres migration error is loud: it throws, version stays 9', String(err).slice(0, 80))
    await L.run('DROP TABLE treasury_auth_sessions')
    await ensurePostgresSchema(L)
  }
  await t.close()
}

async function routeChecks() {
  const secret = randomBytes(24).toString('hex')
  setEnv({
    SQLITE_DB_PATH: join(work, 'routes.db'),
    DATABASE_URL: undefined,
    AUTH_SESSION_SECRET: secret,
    ADMIN_EMAIL_ALLOWLIST: 'admin@example.edu,advisor@example.edu',
    SUPER_ADMIN_EMAIL_ALLOWLIST: 'admin@example.edu',
    ADMIN_CAMPUS_SCOPES: 'advisor@example.edu:NTH',
    ALGORAND_NETWORK: 'testnet',
    NEXT_PUBLIC_NETWORK: undefined,
    NEXT_PUBLIC_ALGORAND_NETWORK: undefined,
    MC_MANAGER_CALLBACK_BASE_URL: ORIGIN,
    MC_WALLET_CALLBACK_BASE_URL: undefined,
    NEXT_PUBLIC_PORTAL_URL: undefined,
    NEXT_PUBLIC_ALGOD_SERVER: 'http://192.0.2.10',
    NEXT_PUBLIC_ALGOD_PORT: '4001',
    NEXT_PUBLIC_INDEXER_SERVER: 'http://192.0.2.10',
    NEXT_PUBLIC_INDEXER_PORT: '8980',
  })
  const tokenFor = (email: string, nonce = '') => {
    const now = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(JSON.stringify({ sub: email, email, name: email + nonce, role: 'university_admin', isSuperAdmin: false, provider: 'google', iat: now, exp: now + 600 })).toString('base64url')
    return payload + '.' + createHmac('sha256', secret).update('mc-admin-session-v1.' + payload).digest('base64url')
  }
  const SUPER = tokenFor('admin@example.edu')
  const SUPER_NEW = tokenFor('admin@example.edu', ' again')
  const ADVISOR = tokenFor('advisor@example.edu')
  type Res = { status: number; body: any; setCookie: string | null }
  const call = async (handler: any, method: string, path: string, token: string | null, body?: unknown, cookie?: string | null, params?: Record<string, string>): Promise<Res> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token) headers['x-metacampus-admin-token'] = token
    if (cookie) headers.cookie = TREASURY_AUTH_COOKIE + '=' + cookie
    const req = new NextRequest('http://localhost' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const res: Response = await handler(req, { params: Promise.resolve(params ?? {}) })
    return { status: res.status, body: await res.json().catch(() => null), setCookie: res.headers.get('set-cookie') }
  }
  const cookieFrom = (r: Res) => (r.setCookie?.match(new RegExp(TREASURY_AUTH_COOKIE + '=([^;]+)')) || [])[1] ?? null

  const T = algosdk.generateAccount()
  const T2 = algosdk.generateAccount()
  const TA = T.addr.toString()
  const studentAcct = algosdk.generateAccount().addr.toString()
  const studentB = algosdk.generateAccount().addr.toString()

  // Offline algod/indexer: params, the mC Token asset and holdings; the indexer is "down" (503).
  const realFetch = globalThis.fetch
  const hosts = new Set<string>()
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(typeof input === 'string' ? input : input?.url ?? input))
    hosts.add(url.hostname)
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
    if (url.port === '4001' && url.pathname === '/v2/transactions/params') {
      return json(200, { 'genesis-id': 'testnet-v1.0', 'genesis-hash': 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'last-round': 1000, 'min-fee': 1000 })
    }
    const asset = url.pathname.match(/^\/v2\/assets\/(\d+)$/)
    if (url.port === '4001' && asset) return json(200, { index: Number(asset[1]), params: { creator: TA, manager: TA, reserve: TA, freeze: TA, clawback: TA, decimals: 0, total: 1000000 } })
    const holding = url.pathname.match(/^\/v2\/accounts\/([A-Z2-7]+)\/assets\/(\d+)$/)
    if (url.port === '4001' && holding) {
      const who = decodeURIComponent(holding[1])
      return json(200, { 'asset-holding': { 'asset-id': Number(holding[2]), amount: who === TA ? 100 : 0, 'is-frozen': false } })
    }
    return json(503, { message: 'unavailable in tests' })
  }) as typeof fetch

  try {
    const { POST: challengePOST, GET: challengeGET } = await import('../../app/api/auth/treasury/challenge/route')
    const { POST: callbackPOST } = await import('../../app/api/auth/treasury/callback/route')
    const { GET: statusGET } = await import('../../app/api/auth/treasury/status/route')
    const { GET: listGET, POST: createPOST } = await import('../../app/api/badge-requests/route')
    const { POST: approvePOST } = await import('../../app/api/badge-requests/approve/route')
    const { POST: sealedPOST } = await import('../../app/api/badge-requests/[id]/sealed/route')
    const { GET: oneGET } = await import('../../app/api/badge-requests/[id]/route')
    const { POST: verifyPOST } = await import('../../app/api/badge-requests/verify/route')
    const { getCatalogStore, getStudentStore } = await import('../../lib/storage')
    const catalog = getCatalogStore()
    const students = getStudentStore()
    const north = await catalog.createCampus({ name: 'North Campus', code: 'NTH' })
    const south = await catalog.createCampus({ name: 'South Campus', code: 'STH' })
    const dept = await catalog.createDepartment({ campusId: north.id, name: 'Computer Science', code: 'CS' })
    const course = await catalog.createCourse({ departmentId: dept.id, name: 'Intro to Programming', code: 'CS101', credits: 4 })
    const s1 = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0101' })
    await students.linkStudent(s1.id, { studentHash: '0x' + 'ab'.repeat(32), walletAddress: studentAcct })
    const s2 = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0102' })
    await students.linkStudent(s2.id, { studentHash: '0x' + 'cd'.repeat(32), walletAddress: studentB })

    // Google-only access still covers creating, verifying and viewing requests.
    let r = await call(createPOST, 'POST', '/api/badge-requests', SUPER, { campusId: north.id, studentRowId: s1.id, walletAddress: studentAcct, walletVerified: true })
    ok(r.status === 201, 'Google only: record a badge request → 201 (no Treasury sign-in needed)', String(r.status))
    const hash1 = r.body.data.requestHash as string
    r = await call(createPOST, 'POST', '/api/badge-requests', ADVISOR, { campusId: north.id, studentRowId: s2.id, walletAddress: studentB })
    const hash2 = r.body?.data?.requestHash as string
    r = await call(verifyPOST, 'POST', '/api/badge-requests/verify', ADVISOR, { campusId: north.id, requestHash: hash2 })
    ok(r.status === 200, 'Google only: university admin verifies identity and wallet → 200', String(r.status))
    r = await call(listGET, 'GET', '/api/badge-requests?campusId=' + north.id, SUPER)
    ok(r.status === 200 && r.body.data.treasuryAuth?.authorized === false && r.body.data.treasuryAuth?.message === TREASURY_NOT_CONFIGURED_MESSAGE, 'list: Google only, campus without Treasury → treasuryAuth not authorized, not-configured message', JSON.stringify(r.body?.data?.treasuryAuth))

    const approveBody = (hash: string) => ({ campusId: north.id, requestHash: hash, courseId: course.id, term: 'Fall 2026', sessionAsa: 7 })
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', SUPER, approveBody(hash1))
    ok(r.status === 409 && r.body.error === TREASURY_NOT_CONFIGURED_MESSAGE, 'approve: campus without Treasury → 409 not configured', String(r.status))
    r = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
    ok(r.status === 409 && r.body.error === TREASURY_NOT_CONFIGURED_MESSAGE, 'challenge route: campus without Treasury → 409 not configured', String(r.status))

    await catalog.setCampusTreasury(north.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')

    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', null, approveBody(hash1))
    ok(r.status === 401, 'approve: no admin session → 401', String(r.status))
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', SUPER, approveBody(hash1))
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE && r.body.treasuryAuthRequired === true, 'approve: super admin without a Treasury sign-in → 403 prompt', String(r.status))
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', ADVISOR, approveBody(hash2))
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE, 'approve: university admin without a Treasury sign-in → 403 prompt', String(r.status))

    r = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', null, { campusId: north.id })
    ok(r.status === 401, 'challenge route: no admin session → 401', String(r.status))
    r = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', ADVISOR, { campusId: south.id })
    ok(r.status === 403, 'challenge route: university admin on another campus → 403 (scope)', String(r.status))
    r = await call(challengeGET, 'GET', '/api/auth/treasury/challenge', SUPER)
    ok(r.status === 405, 'challenge route: GET → 405', String(r.status))
    r = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=x', null)
    ok(r.status === 401, 'status route: no admin session → 401', String(r.status))
    r = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, [1])
    ok(r.status === 400 && r.body.ok === false, 'callback route: non-object body → 400', String(r.status))

    // L3: the callback body is capped at 4 KB, enforced before parsing (no request.json()).
    const bigText = 'x'.repeat(5000)
    r = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, undefined)
    ok(r.status === 400, 'callback route: empty body → 400', String(r.status))
    const rawCall = async (body: string, extra: Record<string, string> = {}) => {
      const req = new NextRequest('http://localhost/api/auth/treasury/callback', { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body })
      const res = await callbackPOST(req)
      return { status: res.status, body: (await res.json().catch(() => null)) as any }
    }
    let raw = await rawCall(bigText)
    ok(raw.status === 413, 'L3: a 5000-byte body → 413 (before it is parsed: it is not JSON, so a parse would have said 400)', String(raw.status))
    raw = await rawCall(JSON.stringify({ v: 2, sid: 'a'.repeat(32), nonce: 'b'.repeat(48), address: 'A'.repeat(58), signature: 'S'.repeat(5000) }))
    ok(raw.status === 413, 'L3: a JSON body over 4 KB → 413', String(raw.status))
    raw = await rawCall('{}', { 'content-length': '9999' })
    ok(raw.status === 413, 'L3: a declared Content-Length over 4 KB → 413 without reading the body', String(raw.status))
    raw = await rawCall(JSON.stringify({ v: 2, sid: 'a'.repeat(32), nonce: 'b'.repeat(48), address: 'A'.repeat(58), signature: 'S'.repeat(88) }))
    ok(raw.status === 410, 'L3: a normal-size body is still processed (unknown sid → 410)', String(raw.status))

    // M1 over the routes: the challenge goes through one "instance" and the callback and status through another.
    await catalog.setCampusTreasury(north.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')
    {
      const { resetTreasuryAuthStoreForTests } = await import('../../lib/storage')
      const chA = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
      resetTreasuryAuthStoreForTests() // a fresh store handle, as on another serverless instance
      const globals = Object.keys(globalThis).filter((k) => /treasury/i.test(k))
      ok(globals.length === 0, 'two instances: there is no in-process session cache on globalThis', globals.join(','))
      const msgB = buildTreasuryAuthMessage(ORIGIN, north.id, TA, chA.body.sid, chA.body.nonce, 'step-up')
      const cbB = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: chA.body.sid, nonce: chA.body.nonce, address: TA, signature: sign(msgB, T.sk) })
      ok(cbB.status === 200, 'two instances: callback through a fresh handle completes the challenge (not 410)', String(cbB.status))
      resetTreasuryAuthStoreForTests()
      const stB = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=' + chA.body.sid, SUPER)
      ok(stB.status === 200 && stB.body.status === 'verified' && !!cookieFrom(stB), 'two instances: status through another fresh handle collects the cookie')
      const stC = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=' + chA.body.sid, SUPER)
      ok(stC.body?.status === 'expired', 'status after collect → expired')
      const cbC = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: chA.body.sid, nonce: chA.body.nonce, address: TA, signature: sign(msgB, T.sk) })
      ok(cbC.status === 410, 'callback after collect → 410', String(cbC.status))
    }
    // L1 and L2 over the route: v as a string and a non-standard signature are refused.
    {
      const chV = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
      const msgV = buildTreasuryAuthMessage(ORIGIN, north.id, TA, chV.body.sid, chV.body.nonce, 'step-up')
      const sigV = sign(msgV, T.sk)
      let x = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: '1', sid: chV.body.sid, nonce: chV.body.nonce, address: TA, signature: sigV })
      ok(x.status === 400, 'L1 route: v "1" (string) → 400', String(x.status))
      x = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: chV.body.sid, nonce: chV.body.nonce, address: TA, signature: sigV.replace(/=+$/, '') })
      ok(x.status === 401, 'L2 route: unpadded signature → 401', String(x.status))
    }
    // Failed callbacks per sid: 10 a minute, then 429 (even for a correct one); another sid is unaffected.
    {
      const chF = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
      const chG = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
      const wrong = { v: 2, sid: chF.body.sid, nonce: 'f'.repeat(48), address: TA, signature: 'A'.repeat(86) + '==' }
      const codes: number[] = []
      for (let i = 0; i < 10; i++) codes.push((await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, wrong)).status)
      ok(codes.every((c) => c === 401), 'per-sid limit: ten failed callbacks are answered normally (401)', codes.join(','))
      const msgF = buildTreasuryAuthMessage(ORIGIN, north.id, TA, chF.body.sid, chF.body.nonce, 'step-up')
      const eleventh = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: chF.body.sid, nonce: chF.body.nonce, address: TA, signature: sign(msgF, T.sk) })
      ok(eleventh.status === 429, 'per-sid limit: the 11th attempt on that sid → 429', String(eleventh.status))
      const msgG = buildTreasuryAuthMessage(ORIGIN, north.id, TA, chG.body.sid, chG.body.nonce, 'step-up')
      const other2 = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: chG.body.sid, nonce: chG.body.nonce, address: TA, signature: sign(msgG, T.sk) })
      ok(other2.status === 200, 'per-sid limit: another sid is not affected', String(other2.status))
    }
    // L4: logout clears the Treasury cookie as well as the admin session cookie.
    {
      const { POST: logoutPOST } = await import('../../app/auth/logout/route')
      const res = await logoutPOST(new NextRequest('http://localhost/auth/logout', { method: 'POST', headers: { origin: 'http://localhost', cookie: 'mc_treasury_auth=abc; mc_admin_session=def' } }))
      const cookies = res.headers.getSetCookie()
      const cleared = (name: string) => cookies.some((c) => c.startsWith(name + '=;') && /Max-Age=0/i.test(c) && /Path=\//.test(c))
      ok(res.status === 303 && cleared('mc_admin_session') && cleared('mc_treasury_auth'), 'L4: logout clears mc_admin_session and mc_treasury_auth', cookies.map((c) => c.split(';')[0]).join(' | '))
    }

    // Full sign-in for the super admin.
    const signIn = async (token: string, campusId: number, acct = T): Promise<string | null> => {
      const ch = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', token, { campusId })
      if (ch.status !== 200) return null
      const msg = buildTreasuryAuthMessage(ORIGIN, campusId, ch.body.treasury, ch.body.sid, ch.body.nonce, 'step-up')
      const cb = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: ch.body.sid, nonce: ch.body.nonce, address: acct.addr.toString(), signature: sign(msg, acct.sk) })
      if (cb.status !== 200 || JSON.stringify(cb.body) !== '{"ok":true}') return null
      const st = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, token)
      return st.body?.status === 'verified' ? cookieFrom(st) : null
    }
    const ch = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
    ok(ch.status === 200 && ch.body.deepLink.includes('callback=' + encodeURIComponent(ORIGIN + '/api/auth/treasury/callback')) && ch.body.treasury === TA, 'challenge route: 200 with the deep link to <MC_WALLET_CALLBACK_BASE_URL>/api/auth/treasury/callback', String(ch.status))
    let st = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, SUPER)
    ok(st.status === 200 && st.body.status === 'pending' && !cookieFrom(st), 'status route: pending, no cookie yet')
    const msg = buildTreasuryAuthMessage(ORIGIN, north.id, TA, ch.body.sid, ch.body.nonce, 'step-up')
    let cb = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: ch.body.sid, nonce: ch.body.nonce, address: T2.addr.toString(), signature: sign(msg, T2.sk) })
    ok(cb.status === 403 && cb.body.error === SIGNER_NOT_TREASURY_MESSAGE, 'callback route: wrong signer → 403', String(cb.status))
    cb = await call(callbackPOST, 'POST', '/api/auth/treasury/callback', null, { v: 2, sid: ch.body.sid, nonce: ch.body.nonce, address: TA, signature: sign(msg, T.sk) })
    ok(cb.status === 200 && JSON.stringify(cb.body) === '{"ok":true}', 'callback route: good signature → 200 { ok: true }', String(cb.status))
    st = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, ADVISOR)
    ok(st.status === 404, 'status route: another Google session cannot collect it → 404', String(st.status))
    st = await call(statusGET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, SUPER)
    const superCookie = cookieFrom(st)
    ok(st.status === 200 && st.body.status === 'verified' && !!superCookie && /HttpOnly/i.test(st.setCookie || '') && /SameSite=lax/i.test(st.setCookie || '') && /Max-Age=900/.test(st.setCookie || ''), 'status route: verified sets mc_treasury_auth (httpOnly, SameSite=Lax, 15 minutes)', st.setCookie?.replace(/=[^;]+/, '=…') ?? '')

    r = await call(listGET, 'GET', '/api/badge-requests?campusId=' + north.id, SUPER, undefined, superCookie)
    ok(r.body?.data?.treasuryAuth?.authorized === true && r.body.data.treasuryAuth.treasury === TA, 'list: with the cookie → treasuryAuth authorized')
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', SUPER_NEW, approveBody(hash1), superCookie)
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE, 'approve: cookie from an earlier Google session → 403', String(r.status))
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', SUPER, approveBody(hash1), superCookie)
    ok(r.status === 201 && r.body.data.status === 'seal_queued' && Array.isArray(r.body.data.unsignedTxns) && r.body.data.unsignedTxns.length === 2, 'approve: super admin with a Treasury sign-in → 201, unsigned seal group of 2', String(r.status) + ' ' + (r.body?.error ?? ''))
    const issId = r.body?.data?.id as number

    r = await call(oneGET, 'GET', '/api/badge-requests/' + issId, SUPER, undefined, null, { id: String(issId) })
    ok(r.status === 200 && r.body.data.unsignedTxns === null && r.body.data.treasuryAuthRequired === true && r.body.data.notice === TREASURY_AUTH_REQUIRED_MESSAGE, 'issuance GET: viewing works with Google only, but the unsigned group is withheld', String(r.status))
    r = await call(oneGET, 'GET', '/api/badge-requests/' + issId, SUPER, undefined, superCookie, { id: String(issId) })
    ok(r.status === 200 && Array.isArray(r.body.data.unsignedTxns) && r.body.data.unsignedTxns.length === 2, 'issuance GET: with the Treasury sign-in → fresh unsigned group')

    const TXID = 'A'.repeat(52)
    r = await call(sealedPOST, 'POST', '/api/badge-requests/' + issId + '/sealed', null, { txId: TXID }, null, { id: String(issId) })
    ok(r.status === 401, 'record seal: no admin session → 401', String(r.status))
    r = await call(sealedPOST, 'POST', '/api/badge-requests/' + issId + '/sealed', SUPER, { txId: TXID }, null, { id: String(issId) })
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE, 'record seal: without a Treasury sign-in → 403 prompt', String(r.status))
    r = await call(sealedPOST, 'POST', '/api/badge-requests/' + issId + '/sealed', ADVISOR, { txId: TXID }, superCookie, { id: String(issId) })
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE, "record seal: another admin's cookie → 403", String(r.status))

    // University admin: own sign-in on their campus works; a cookie for another campus does not.
    const advisorCookie = await signIn(ADVISOR, north.id)
    ok(!!advisorCookie, 'university admin: Treasury sign-in on their campus (challenge → callback → status) gives a cookie')
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', ADVISOR, approveBody(hash2), advisorCookie)
    ok(r.status === 201, 'approve: university admin with a Treasury sign-in → 201', String(r.status) + ' ' + (r.body?.error ?? ''))
    await catalog.setCampusTreasury(south.id, { treasuryAddress: TA }, 'admin@example.edu', 'testnet')
    const southCookie = await signIn(SUPER, south.id)
    ok(!!southCookie, 'super admin: Treasury sign-in on another campus with the same address')
    r = await call(sealedPOST, 'POST', '/api/badge-requests/' + issId + '/sealed', SUPER, { txId: TXID }, southCookie, { id: String(issId) })
    ok(r.status === 403, 'record seal: cookie for a different campus → 403', String(r.status))
    r = await call(sealedPOST, 'POST', '/api/badge-requests/' + issId + '/sealed', SUPER, { txId: TXID }, superCookie, { id: String(issId) })
    ok(r.status === 200 && r.body.data.status === 'sealed' && r.body.data.sealChainVerified === false, 'record seal: with the Treasury sign-in → 200 (indexer down: recorded, not chain-verified)', String(r.status) + ' ' + (r.body?.error ?? ''))

    // Treasury changed afterwards: the earlier cookie stops working.
    await catalog.setCampusTreasury(north.id, { treasuryAddress: T2.addr.toString() }, 'admin@example.edu', 'testnet')
    r = await call(listGET, 'GET', '/api/badge-requests?campusId=' + north.id, ADVISOR, undefined, advisorCookie)
    ok(r.body?.data?.treasuryAuth?.authorized === false, 'list: after the campus Treasury changed, the earlier cookie is no longer valid')
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', ADVISOR, approveBody(hash2), advisorCookie)
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE, 'approve: Treasury changed after sign-in → 403', String(r.status))

    process.env.ALGORAND_NETWORK = 'mainnet'
    r = await call(challengePOST, 'POST', '/api/auth/treasury/challenge', SUPER, { campusId: north.id })
    ok(r.status === 409 && r.body.error === MAINNET_BLOCKED_MESSAGE, 'challenge route: MainNet → 409 MainNet blocked', String(r.status))
    r = await call(approvePOST, 'POST', '/api/badge-requests/approve', SUPER, approveBody(hash2), superCookie)
    ok(r.status === 409 && r.body.error === MAINNET_BLOCKED_MESSAGE, 'approve: MainNet → 409 MainNet blocked (before the Treasury check)', String(r.status))
    process.env.ALGORAND_NETWORK = 'testnet'
    ok([...hosts].every((h) => h === '192.0.2.10'), 'no network: every chain read went to the stub at 192.0.2.10', [...hosts].join(','))
  } finally {
    globalThis.fetch = realFetch
  }
}

async function main() {
  console.log('backend: ' + backendLabel())
  setEnv({ AUTH_SESSION_SECRET: randomBytes(24).toString('hex'), ALGORAND_NETWORK: 'testnet', NEXT_PUBLIC_NETWORK: undefined, NEXT_PUBLIC_ALGORAND_NETWORK: undefined, CAMPUS_TREASURY_ADDRESSES: undefined, NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: undefined })
  await libChecks()
  if (backendLabel() === 'SQLite') await routeChecks()
  else console.log('(route checks run on the SQLite backend; the lifecycle and cookie checks above cover both stores)')
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    setEnv(savedEnv)
    rmSync(work, { recursive: true, force: true })
    console.log(failures ? '\n' + failures + ' check(s) FAILED' : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  })
