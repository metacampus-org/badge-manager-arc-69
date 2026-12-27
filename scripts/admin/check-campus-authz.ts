/**
 * Campus data for the two non-super-admin principals, and the Treasury-only login with mC Badge
 * Manager App (treasury-auth-protocol-v1 section 7), on SQLite or Postgres (TEST_DB=pglite):
 *  - migrations: treasury_auth_sessions.purpose and .failure (SQLite 8 → 9, Postgres 10 → 11), loud on error
 *  - Treasury callback origin: resolution order, error text, production refusals, normalization
 *  - the challenge dialog error text (challengeErrorText)
 * On SQLite it also calls the route handlers and middleware in process:
 *  - Treasury login through the real challenge → callback → status flow; fail closed when the signer is
 *    the Treasury of no campus or of another campus; one campus per login when a Treasury serves several
 *  - an authorization matrix (super admin, Google university admin scoped to NTH, Treasury login for NTH,
 *    no session) over campus, department, course, badge-request, Treasury, student and sign-up routes
 *  - course archive with no delete route, DEMO_READ_ONLY, logout, Google precedence
 *
 * Keys: throwaway accounts from algosdk.generateAccount(), in memory only. No network: algod is a
 * stubbed fetch at 192.0.2.10 (TEST-NET-1).
 *
 *   node --import tsx scripts/admin/check-campus-authz.ts               (SQLite)
 *   TEST_DB=pglite node --import tsx scripts/admin/check-campus-authz.ts (embedded Postgres)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac, randomBytes } from 'node:crypto'
import algosdk from 'algosdk'
import { NextRequest } from 'next/server'
import { AcademicStructureRepo, ensureAcademicSchema } from '../../lib/academic-structure'
import { TreasuryAuthSessionRepo } from '../../lib/treasury-auth-store'
import { TreasuryLoginSessionRepo } from '../../lib/treasury-login-store'
import { ensurePostgresSchema, readPostgresSchemaVersion } from '../../lib/storage/postgres-schema'
import type { PgSqlDb } from '../../lib/storage/sql-db'
import { ServerMisconfiguredError } from '../../lib/mc-wallet-auth'
import { TREASURY_CALLBACK_NOT_SET_MESSAGE, resolveTreasuryCallbackOrigin } from '../../lib/treasury-callback-origin'
import { SIGNER_NOT_TREASURY_MESSAGE, TREASURY_AUTH_REQUIRED_MESSAGE, buildTreasuryAuthMessage } from '../../lib/treasury-auth'
import { TREASURY_LOGIN_NOT_ALLOWED_MESSAGE, TREASURY_LOGIN_NO_CAMPUS_MESSAGE } from '../../lib/treasury-messages'
import { backendLabel, openTestDb } from './test-db'

let failures = 0
let passes = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (extra ? '  ' + extra : ''))
  if (cond) passes++
  else failures++
}

const ORIGIN = 'https://192.0.2.10:3000'
const sign = (msg: string, sk: Uint8Array) => Buffer.from(algosdk.signBytes(new TextEncoder().encode(msg), sk)).toString('base64')
const work = mkdtempSync(join(tmpdir(), 'mc-campus-authz-'))
const ENV_KEYS = ['AUTH_SESSION_SECRET', 'ALGORAND_NETWORK', 'NEXT_PUBLIC_NETWORK', 'NEXT_PUBLIC_ALGORAND_NETWORK', 'CAMPUS_TREASURY_ADDRESSES', 'NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS', 'MC_MANAGER_CALLBACK_BASE_URL', 'MC_WALLET_CALLBACK_BASE_URL', 'NEXT_PUBLIC_PORTAL_URL', 'SQLITE_DB_PATH', 'DATABASE_URL', 'ADMIN_EMAIL_ALLOWLIST', 'SUPER_ADMIN_EMAIL_ALLOWLIST', 'ADMIN_CAMPUS_SCOPES', 'NEXT_PUBLIC_ALGOD_SERVER', 'NEXT_PUBLIC_ALGOD_PORT', 'NEXT_PUBLIC_INDEXER_SERVER', 'NEXT_PUBLIC_INDEXER_PORT', 'NEXT_PUBLIC_ALGOD_TOKEN', 'NEXT_PUBLIC_INDEXER_TOKEN', 'DEMO_READ_ONLY', 'AUTH_COOKIE_SECURE']
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const setEnv = (env: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

// --- Callback origin and dialog text (no database) ------------------------------------------------
async function originChecks() {
  const lan = () => '192.0.2.44'
  const throwsWith = (env: Record<string, string | undefined>, re: RegExp, label: string) => {
    try {
      const got = resolveTreasuryCallbackOrigin(env, lan)
      ok(false, label, 'returned ' + JSON.stringify(got))
    } catch (e) {
      ok(e instanceof ServerMisconfiguredError && re.test((e as Error).message), label, (e as Error).message.slice(0, 90))
    }
  }
  const all = { MC_MANAGER_CALLBACK_BASE_URL: 'https://manager.example.org', MC_WALLET_CALLBACK_BASE_URL: 'https://wallet.example.org', NEXT_PUBLIC_PORTAL_URL: 'https://portal.example.org', NODE_ENV: 'production' }
  let r = resolveTreasuryCallbackOrigin(all, lan)
  ok(r.origin === 'https://manager.example.org' && r.source === 'MC_MANAGER_CALLBACK_BASE_URL', 'origin order: MC_MANAGER_CALLBACK_BASE_URL first')
  r = resolveTreasuryCallbackOrigin({ ...all, MC_MANAGER_CALLBACK_BASE_URL: '  ' }, lan)
  ok(r.origin === 'https://wallet.example.org' && r.source === 'MC_WALLET_CALLBACK_BASE_URL', 'origin order: then MC_WALLET_CALLBACK_BASE_URL (blank counts as unset)')
  r = resolveTreasuryCallbackOrigin({ NEXT_PUBLIC_PORTAL_URL: 'https://portal.example.org', NODE_ENV: 'production' }, lan)
  ok(r.origin === 'https://portal.example.org' && r.source === 'NEXT_PUBLIC_PORTAL_URL', 'origin order: then NEXT_PUBLIC_PORTAL_URL')
  r = resolveTreasuryCallbackOrigin({ NODE_ENV: 'development', PORT: '3005' }, lan)
  ok(r.origin === 'http://192.0.2.44:3005' && r.source === 'LAN auto-detect', 'origin order: LAN auto-detect last, in development (PORT honored)')
  r = resolveTreasuryCallbackOrigin({ NODE_ENV: 'development', MC_MANAGER_CALLBACK_BASE_URL: 'http://192.0.2.10:3000/' }, lan)
  ok(r.origin === 'http://192.0.2.10:3000', 'development: http accepted; trailing slash stripped')
  r = resolveTreasuryCallbackOrigin({ NODE_ENV: 'production', MC_MANAGER_CALLBACK_BASE_URL: 'https://demo.example.org///' }, lan)
  ok(r.origin === 'https://demo.example.org', 'production: https origin, trailing slashes stripped')
  throwsWith({ NODE_ENV: 'production' }, /^MC_MANAGER_CALLBACK_BASE_URL is not set\./, 'production with nothing set: refuses LAN auto-detect; error names MC_MANAGER_CALLBACK_BASE_URL')
  throwsWith({}, /^MC_MANAGER_CALLBACK_BASE_URL is not set\./, 'NODE_ENV unset counts as production (no LAN auto-detect)')
  throwsWith({ NODE_ENV: 'test' }, /^MC_MANAGER_CALLBACK_BASE_URL is not set\./, 'NODE_ENV=test: no LAN auto-detect')
  ok(TREASURY_CALLBACK_NOT_SET_MESSAGE.startsWith('MC_MANAGER_CALLBACK_BASE_URL is not set.') && !/MC_WALLET/.test(TREASURY_CALLBACK_NOT_SET_MESSAGE), 'error text names MC_MANAGER_CALLBACK_BASE_URL (not MC_WALLET_CALLBACK_BASE_URL)')
  throwsWith({ NODE_ENV: 'production', MC_MANAGER_CALLBACK_BASE_URL: 'http://192.0.2.10:3000' }, /must use https outside development.*MC_MANAGER_CALLBACK_BASE_URL/, 'production: http origin refused')
  throwsWith({ NODE_ENV: 'production', MC_WALLET_CALLBACK_BASE_URL: 'http://192.0.2.10:3000' }, /^MC_WALLET_CALLBACK_BASE_URL must use https/, 'production: http in the fallback variable refused, naming that variable')
  throwsWith({ NODE_ENV: 'production', MC_MANAGER_CALLBACK_BASE_URL: 'https://demo.example.org/portal' }, /origin only/, 'a path is refused')
  throwsWith({ NODE_ENV: 'production', MC_MANAGER_CALLBACK_BASE_URL: 'https://demo.example.org?x=1' }, /origin only/, 'a query is refused')
  throwsWith({ NODE_ENV: 'production', MC_MANAGER_CALLBACK_BASE_URL: 'demo.example.org' }, /not a valid URL/, 'a bare host is refused')
  throwsWith({ NODE_ENV: 'production', MC_MANAGER_CALLBACK_BASE_URL: 'ftp://demo.example.org' }, /must be an https origin/, 'a non-http scheme is refused')
  try {
    resolveTreasuryCallbackOrigin({ NODE_ENV: 'development' }, () => null)
    ok(false, 'development with no LAN address: throws')
  } catch (e) {
    const m = (e as Error).message
    ok(e instanceof ServerMisconfiguredError && /Could not detect a LAN IPv4/.test(m) && /MC_MANAGER_CALLBACK_BASE_URL/.test(m) && /192\.0\.2\.10/.test(m), 'development with no LAN address: error names MC_MANAGER_CALLBACK_BASE_URL with a 192.0.2.10 example', m.slice(0, 90))
  }

  const { challengeErrorText } = await import('../../components/treasury-sign-in')
  ok(challengeErrorText(500, { error: 'server_misconfigured', message: TREASURY_CALLBACK_NOT_SET_MESSAGE }) === TREASURY_CALLBACK_NOT_SET_MESSAGE, 'dialog: shows the server message (not the error code)')
  ok(challengeErrorText(409, { error: 'This campus is archived.' }) === 'This campus is archived.', 'dialog: shows the server error text when there is no message')
  ok(challengeErrorText(502, null) === 'Could not start the Treasury sign-in (HTTP 502).', 'dialog: non-JSON answer → status text')
  ok(/Could not reach the server/.test(challengeErrorText(null, null)), 'dialog: network error text')
  ok(/did not answer in time/.test(challengeErrorText(null, null, true)), 'dialog: timeout text')
}

// --- Migrations (both backends) -------------------------------------------------------------------
async function migrationChecks() {
  const t = await openTestDb(work)
  const repo = new AcademicStructureRepo(t.db)
  const sessions = new TreasuryAuthSessionRepo(t.db)
  const campus = await repo.createCampus({ name: 'North Campus', code: 'NTH' })
  const cols = await t.columns('treasury_auth_sessions')
  ok(cols.includes('purpose') && cols.includes('failure'), 'schema: treasury_auth_sessions has purpose and failure')
  for (const table of ['treasury_login_sessions', 'treasury_login_campus_left', 'treasury_login_campus_snapshot']) {
    ok((await t.columns(table)).length > 0, 'schema: ' + table + ' exists (L2)')
  }
  const step = await sessions.create({ sid: 'a'.repeat(32), nonce: 'b'.repeat(48), campusId: campus.id, treasury: 'T'.repeat(58), origin: ORIGIN, adminTokenHash: 'h'.repeat(32), expiresAt: new Date(Date.now() + 60000).toISOString(), createdAt: new Date().toISOString(), verifiedAt: null } as any)
  void step
  const row = await sessions.get('a'.repeat(32))
  ok(row?.purpose === 'step-up' && row.failure === null, 'store: purpose defaults to step-up, failure null', JSON.stringify({ p: row?.purpose, f: row?.failure }))
  ok((await sessions.markFailed('a'.repeat(32), 'no-campus')) === false, 'store: markFailed does not touch a step-up row')
  if (t.raw) {
    const Database = (await import('better-sqlite3')).default
    const old = new Database(join(work, 'v8.db'))
    ensureAcademicSchema(old)
    old.exec('DROP TABLE treasury_auth_sessions')
    old.exec("CREATE TABLE treasury_auth_sessions (sid TEXT PRIMARY KEY, nonce TEXT NOT NULL, campusId INTEGER NOT NULL, treasury TEXT NOT NULL, origin TEXT NOT NULL, adminTokenHash TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','verified','collected')), expiresAt TEXT NOT NULL, verifiedAt TEXT, createdAt TEXT NOT NULL)")
    old.exec("INSERT INTO treasury_auth_sessions (sid, nonce, campusId, treasury, origin, adminTokenHash, status, expiresAt, createdAt) VALUES ('" + 'c'.repeat(32) + "','n',1,'t','o','h','pending','e','c')")
    old.pragma('user_version = 8')
    ensureAcademicSchema(old)
    const c2 = (old.prepare('PRAGMA table_info(treasury_auth_sessions)').all() as Array<{ name: string }>).map((c) => c.name)
    const kept = old.prepare('SELECT purpose, failure FROM treasury_auth_sessions').get() as { purpose: string; failure: string | null } | undefined
    ok(Number(old.pragma('user_version', { simple: true })) === 9 && c2.includes('purpose') && c2.includes('failure'), 'SQLite migration: user_version 8 → 9 adds purpose and failure')
    ok(kept?.purpose === 'step-up' && kept.failure === null, 'SQLite migration: an existing sign-in row becomes purpose step-up')
    ensureAcademicSchema(old)
    ok(Number(old.pragma('user_version', { simple: true })) === 9, 'SQLite migration to 9 is idempotent')
    let bad: string | null = null
    try {
      old.exec("UPDATE treasury_auth_sessions SET purpose = 'bogus'")
    } catch (e) {
      bad = String(e)
    }
    ok(!!bad && /CHECK/i.test(bad), 'SQLite: purpose is limited to step-up and login')
    old.close()
    const broken = new Database(join(work, 'v8-broken.db'))
    ensureAcademicSchema(broken)
    broken.exec('DROP TABLE treasury_auth_sessions')
    broken.exec('CREATE VIEW treasury_auth_sessions AS SELECT 1 AS sid')
    broken.pragma('user_version = 8')
    let err: unknown = null
    try {
      ensureAcademicSchema(broken)
    } catch (e) {
      err = e
    }
    ok(!!err && Number(broken.pragma('user_version', { simple: true })) === 8, 'SQLite migration error is loud: it throws and user_version stays 8', String(err).slice(0, 80))
    broken.close()
  } else {
    const L = t.db as PgSqlDb
    await L.run('ALTER TABLE treasury_auth_sessions DROP COLUMN purpose')
    await L.run('ALTER TABLE treasury_auth_sessions DROP COLUMN failure')
    await L.run('UPDATE schema_version SET version = 10 WHERE id = 1')
    await ensurePostgresSchema(L)
    const c2 = await t.columns('treasury_auth_sessions')
    ok((await readPostgresSchemaVersion(L)) === 11 && c2.includes('purpose') && c2.includes('failure'), 'Postgres migration: version 10 → 11 adds purpose and failure')
    ok((await sessions.get('a'.repeat(32)))?.purpose === 'step-up', 'Postgres migration: an existing sign-in row becomes purpose step-up')
    await ensurePostgresSchema(L)
    ok((await readPostgresSchemaVersion(L)) === 11, 'Postgres migration to 11 is idempotent')
    let bad: unknown = null
    try {
      await L.run("UPDATE treasury_auth_sessions SET purpose = 'bogus'")
    } catch (e) {
      bad = e
    }
    ok(!!bad, 'Postgres: purpose is limited to step-up and login')
    await L.run('DROP TABLE treasury_auth_sessions')
    await L.run('CREATE VIEW treasury_auth_sessions AS SELECT 1 AS sid')
    await L.run('UPDATE schema_version SET version = 10 WHERE id = 1')
    let err: unknown = null
    try {
      await ensurePostgresSchema(L)
    } catch (e) {
      err = e
    }
    ok(!!err && (await readPostgresSchemaVersion(L)) === 10, 'Postgres migration error is loud: it throws, version stays 10', String(err).slice(0, 80))
    await L.run('DROP VIEW treasury_auth_sessions')
  }
  await t.close()
}

// --- Routes and middleware (SQLite) ---------------------------------------------------------------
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
    CAMPUS_TREASURY_ADDRESSES: undefined,
    NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: undefined,
    MC_MANAGER_CALLBACK_BASE_URL: ORIGIN,
    MC_WALLET_CALLBACK_BASE_URL: undefined,
    NEXT_PUBLIC_PORTAL_URL: undefined,
    NEXT_PUBLIC_ALGOD_SERVER: 'http://192.0.2.10',
    NEXT_PUBLIC_ALGOD_PORT: '4001',
    NEXT_PUBLIC_INDEXER_SERVER: 'http://192.0.2.10',
    NEXT_PUBLIC_INDEXER_PORT: '8980',
    DEMO_READ_ONLY: undefined,
  })
  const tokenFor = (email: string, isSuperAdmin = false) => {
    const now = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(JSON.stringify({ sub: email, email, name: email, role: isSuperAdmin ? 'super_admin' : 'university_admin', isSuperAdmin, provider: 'google', iat: now, exp: now + 600 })).toString('base64url')
    return payload + '.' + createHmac('sha256', secret).update('mc-admin-session-v1.' + payload).digest('base64url')
  }
  const SUPER = tokenFor('admin@example.edu', true)
  const ADVISOR = tokenFor('advisor@example.edu')
  type Res = { status: number; body: any; cookies: string[]; location: string | null }
  type Who = { token?: string | null; cookie?: string | null }
  const call = async (handler: any, method: string, path: string, who: Who, body?: unknown, params?: Record<string, string>): Promise<Res> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (who.token) headers['x-metacampus-admin-token'] = who.token
    if (who.cookie) headers.cookie = who.cookie
    const req = new NextRequest('http://localhost' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const res: Response = await handler(req, { params: Promise.resolve(params ?? {}) })
    return { status: res.status, body: await res.json().catch(() => null), cookies: res.headers.getSetCookie(), location: res.headers.get('location') }
  }
  const cookieValue = (r: Res, name: string) => {
    const c = r.cookies.find((x) => x.startsWith(name + '=') && !x.startsWith(name + '=;'))
    return c ? c.slice(name.length + 1).split(';')[0] : null
  }
  const cleared = (r: Res, name: string) => r.cookies.some((c) => c.startsWith(name + '=;') || (c.startsWith(name + '=') && /Max-Age=0/i.test(c)))

  const TN = algosdk.generateAccount() // North (and West) Treasury
  const TS = algosdk.generateAccount() // South Treasury
  const TX = algosdk.generateAccount() // the Treasury of no campus
  const TNA = TN.addr.toString()
  const TSA = TS.addr.toString()
  const studentA = algosdk.generateAccount().addr.toString()
  const studentB = algosdk.generateAccount().addr.toString()
  const studentC = algosdk.generateAccount().addr.toString()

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
    if (url.port === '4001' && asset) return json(200, { index: Number(asset[1]), params: { creator: TNA, manager: TNA, reserve: TNA, freeze: TNA, clawback: TNA, decimals: 0, total: 1000000 } })
    const holding = url.pathname.match(/^\/v2\/accounts\/([A-Z2-7]+)\/assets\/(\d+)$/)
    if (url.port === '4001' && holding) {
      const who = decodeURIComponent(holding[1])
      return json(200, { 'asset-holding': { 'asset-id': Number(holding[2]), amount: who === TNA || who === TSA ? 100 : 0, 'is-frozen': false } })
    }
    return json(503, { message: 'unavailable in tests' })
  }) as typeof fetch

  try {
    const challenge = await import('../../app/api/auth/treasury/challenge/route')
    const callback = await import('../../app/api/auth/treasury/callback/route')
    const status = await import('../../app/api/auth/treasury/status/route')
    const pickList = await import('../../app/api/auth/treasury/campuses/route')
    const adminSession = await import('../../app/api/auth/admin-session/route')
    const campuses = await import('../../app/api/admin/campuses/route')
    const campusOne = await import('../../app/api/admin/campuses/[id]/route')
    const campusArchive = await import('../../app/api/admin/campuses/[id]/archive/route')
    const campusUnarchive = await import('../../app/api/admin/campuses/[id]/unarchive/route')
    const campusTreasury = await import('../../app/api/admin/campuses/[id]/treasury/route')
    const departments = await import('../../app/api/admin/departments/route')
    const deptOne = await import('../../app/api/admin/departments/[id]/route')
    const courses = await import('../../app/api/admin/courses/route')
    const courseOne = await import('../../app/api/admin/courses/[id]/route')
    const courseArchive = await import('../../app/api/admin/courses/[id]/archive/route')
    const courseUnarchive = await import('../../app/api/admin/courses/[id]/unarchive/route')
    const requests = await import('../../app/api/badge-requests/route')
    const requestOne = await import('../../app/api/badge-requests/[id]/route')
    const verify = await import('../../app/api/badge-requests/verify/route')
    const approve = await import('../../app/api/badge-requests/approve/route')
    const sealed = await import('../../app/api/badge-requests/[id]/sealed/route')
    const release = await import('../../app/api/badge-requests/[id]/release/route')
    const chain = await import('../../app/api/admin/badge-requests/chain/route')
    const studentsRoute = await import('../../app/api/students/route')
    const treasuryRoute = await import('../../app/api/treasury/route')
    const seeds = await import('../../app/api/treasury/seeds/route')
    const signups = await import('../../app/api/university-signups/route')
    const approveUni = await import('../../app/api/approve-university/route')
    const rejectUni = await import('../../app/api/reject-university/route')
    const transcript = await import('../../app/api/update-transcript/route')
    const curriculum = await import('../../app/api/curriculum/courses/route')
    const logout = await import('../../app/auth/logout/route')
    const loginPage = await import('../../app/auth/login/route')
    const { middleware } = await import('../../middleware')
    const { getCatalogStore, getStudentStore } = await import('../../lib/storage')
    const catalog = getCatalogStore()
    const students = getStudentStore()

    const north = await catalog.createCampus({ name: 'North Campus', code: 'NTH' })
    const south = await catalog.createCampus({ name: 'South Campus', code: 'STH' })
    const west = await catalog.createCampus({ name: 'West Campus', code: 'WST' })
    const bare = await catalog.createCampus({ name: 'No Treasury Campus', code: 'NOT' })
    await catalog.setCampusTreasury(north.id, { treasuryAddress: TNA }, 'admin@example.edu', 'testnet')
    await catalog.setCampusTreasury(south.id, { treasuryAddress: TSA }, 'admin@example.edu', 'testnet')
    await catalog.setCampusTreasury(west.id, { treasuryAddress: TNA }, 'admin@example.edu', 'testnet') // one Treasury, two campuses
    const deptN = await catalog.createDepartment({ campusId: north.id, name: 'Computer Science', code: 'CS' })
    const deptS = await catalog.createDepartment({ campusId: south.id, name: 'Mathematics', code: 'MA' })
    const courseN = await catalog.createCourse({ departmentId: deptN.id, name: 'Intro to Programming', code: 'CS101', credits: 4 })
    const courseS = await catalog.createCourse({ departmentId: deptS.id, name: 'Calculus', code: 'MA101', credits: 4 })
    const sA = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0201' })
    await students.linkStudent(sA.id, { studentHash: '0x' + '1a'.repeat(32), walletAddress: studentA })
    const sB = await students.createStudent({ campusId: north.id, studentId: 'DEMO-0202' })
    await students.linkStudent(sB.id, { studentHash: '0x' + '2b'.repeat(32), walletAddress: studentB })
    const sC = await students.createStudent({ campusId: south.id, studentId: 'DEMO-0203' })
    await students.linkStudent(sC.id, { studentHash: '0x' + '3c'.repeat(32), walletAddress: studentC })

    // --- Picker and login challenge -----------------------------------------------------------
    let r = await call(pickList.GET, 'GET', '/api/auth/treasury/campuses', {})
    const listed = (r.body?.data ?? r.body?.campuses ?? []) as Array<Record<string, unknown>>
    ok(r.status === 200 && listed.some((c) => c.id === north.id) && !listed.some((c) => c.id === bare.id) && listed.every((c) => !('treasuryAddress' in c) && !('treasury' in c)), 'picker: public list of campuses with a Treasury, without addresses', JSON.stringify(r.body).slice(0, 120))
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login' })
    ok(r.status === 400 && r.body.error === 'Choose your campus first.', 'login challenge: no campus picked → 400', String(r.status))
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: bare.id })
    ok(r.status === 404 && r.body.error === 'Choose a campus from the list.', 'L3: login challenge for a campus without a Treasury → 404 "Choose a campus from the list."', String(r.status) + ' ' + r.body?.error)
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: 99999 })
    ok(r.status === 404 && r.body.error === 'Choose a campus from the list.', 'L3: login challenge for an unknown campus → same 404', String(r.status))
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: 'abc' })
    ok(r.status === 404 && r.body.error === 'Choose a campus from the list.', 'L3: login challenge with a malformed campus id → same 404', String(r.status))
    setEnv({ MC_MANAGER_CALLBACK_BASE_URL: undefined })
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: north.id })
    ok(r.status === 500 && r.body.error === 'server_misconfigured' && r.body.message === TREASURY_CALLBACK_NOT_SET_MESSAGE, 'login challenge: no callback origin in production → 500 with the MC_MANAGER_CALLBACK_BASE_URL text', String(r.status))
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', { token: SUPER }, { campusId: north.id })
    ok(r.status === 500 && r.body.message === TREASURY_CALLBACK_NOT_SET_MESSAGE, 'step-up challenge: same origin rule and text', String(r.status))
    setEnv({ MC_WALLET_CALLBACK_BASE_URL: 'https://192.0.2.20' })
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: north.id })
    ok(r.status === 200 && r.body.callback === 'https://192.0.2.20/api/auth/treasury/callback', 'login challenge: falls back to MC_WALLET_CALLBACK_BASE_URL', r.body?.callback)
    setEnv({ MC_WALLET_CALLBACK_BASE_URL: undefined, MC_MANAGER_CALLBACK_BASE_URL: ORIGIN + '/' })
    setEnv({ AUTH_SESSION_SECRET: undefined })
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: north.id })
    ok(r.status === 503, 'login challenge: no AUTH_SESSION_SECRET → 503', String(r.status))
    setEnv({ AUTH_SESSION_SECRET: secret })

    type Login = { cookie: string | null; challenge: Res; callback: Res; status: Res }
    const login = async (campusId: number, acct: algosdk.Account, claim?: string): Promise<Login> => {
      const ch = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId })
      const pending = cookieValue(ch, 'mc_treasury_login_pending')
      const msg = buildTreasuryAuthMessage(ORIGIN, campusId, ch.body.treasury, ch.body.sid, ch.body.nonce, 'login')
      const cb = await call(callback.POST, 'POST', '/api/auth/treasury/callback', {}, { v: 2, sid: ch.body.sid, nonce: ch.body.nonce, address: claim ?? acct.addr.toString(), signature: sign(msg, acct.sk) })
      const st = await call(status.GET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, { cookie: 'mc_treasury_login_pending=' + pending })
      return { cookie: cookieValue(st, 'mc_treasury_login'), challenge: ch, callback: cb, status: st }
    }

    const ch = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: north.id })
    const pendingSet = ch.cookies.find((c) => c.startsWith('mc_treasury_login_pending=')) || ''
    ok(ch.status === 200 && ch.body.purpose === 'login' && /^[0-9a-f]{32}$/.test(ch.body.sid) && /^[0-9a-f]{48}$/.test(ch.body.nonce) && ch.body.treasury === TNA && ch.body.callback === ORIGIN + '/api/auth/treasury/callback', 'login challenge: protocol v2 shape, origin from MC_MANAGER_CALLBACK_BASE_URL (trailing slash stripped)')
    ok(/HttpOnly/i.test(pendingSet) && /SameSite=lax/i.test(pendingSet) && /Path=\/api\/auth\/treasury/.test(pendingSet) && /Max-Age=600/.test(pendingSet) && /^mc_treasury_login_pending=[0-9a-f]{64};/.test(pendingSet), 'login challenge: pending cookie is httpOnly, SameSite=Lax, path /api/auth/treasury, 10 minutes, 64 hex', pendingSet.replace(/=[0-9a-f]+/, '=…'))
    ok(ch.body.deepLink.startsWith('mcbadgemanager://treasury-auth?v=2&purpose=login&sid=' + ch.body.sid + '&nonce=' + ch.body.nonce + '&campus=' + north.id + '&treasury=' + TNA + '&network=testnet&callback='), 'login challenge: same deep link format as the step-up')
    r = await call(status.GET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, {})
    ok(r.status === 404, 'login status: without the pending cookie of the browser that started it → 404', String(r.status))
    r = await call(status.GET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, { cookie: 'mc_treasury_login_pending=' + 'e'.repeat(64) })
    ok(r.status === 404, 'login status: another browser → 404', String(r.status))
    r = await call(status.GET, 'GET', '/api/auth/treasury/status?sid=' + ch.body.sid, { cookie: pendingSet.split(';')[0] })
    ok(r.status === 200 && r.body.status === 'pending' && !cookieValue(r, 'mc_treasury_login'), 'login status: pending, no login cookie yet')

    // Fail closed: the Treasury of no campus.
    let L = await login(north.id, TX)
    ok(L.callback.status === 403 && L.callback.body.error === TREASURY_LOGIN_NO_CAMPUS_MESSAGE, 'fail closed: signer is the Treasury of no campus → callback 403 "' + TREASURY_LOGIN_NO_CAMPUS_MESSAGE + '"', String(L.callback.status))
    ok(L.status.body?.status === 'failed' && L.status.body.error === TREASURY_LOGIN_NO_CAMPUS_MESSAGE && !L.cookie && cleared(L.status, 'mc_treasury_login_pending'), 'fail closed: status failed with the same message; no login cookie is set')
    ok(TREASURY_LOGIN_NO_CAMPUS_MESSAGE === "This wallet isn't the Treasury for any campus.", 'fail closed: exact UI text')
    setEnv({ NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: TX.addr.toString() })
    L = await login(north.id, TX)
    ok(L.callback.status === 403 && !L.cookie, 'login scope: a campus whose Treasury comes only from NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS is not in the login scope → 403', String(L.callback.status))
    setEnv({ NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: undefined })
    L = await login(north.id, TS)
    ok(L.callback.status === 200 && L.status.body?.status === 'verified' && !!L.cookie, 'picked campus is only the entry point: South Treasury picks North → logged in for South', String(L.callback.status))
    r = await call(campuses.GET, 'GET', '/api/admin/campuses', { cookie: 'mc_treasury_login=' + L.cookie })
    const viaNorth = ((r.body?.data ?? []) as Array<{ id: number }>).map((c) => c.id)
    ok(viaNorth.length === 1 && viaNorth[0] === south.id, 'entry point North, signer South: scope is South only', JSON.stringify(viaNorth))
    r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { cookie: 'mc_treasury_login=' + L.cookie }, { name: 'North Campus' }, { id: String(north.id) })
    ok(r.status === 403 || r.status === 404, 'entry point North, signer South: cannot edit North → ' + r.status)
    L = await login(north.id, TX, TSA)
    ok(L.callback.status === 401 && L.status.body?.status === 'pending' && !L.cookie, 'claimed address with another key → 401; the login stays pending (an onlooker cannot end it)', String(L.callback.status))

    // Success, North.
    L = await login(north.id, TN)
    const loginSet = L.status.cookies.find((c) => c.startsWith('mc_treasury_login=')) || ''
    ok(L.callback.status === 200 && L.status.body?.status === 'verified' && L.status.body.campusId === north.id && !!L.cookie, 'login: North Treasury signs for North → verified, login cookie set')
    ok(/HttpOnly/i.test(loginSet) && /SameSite=lax/i.test(loginSet) && /Path=\//.test(loginSet) && /Max-Age=3600/.test(loginSet), 'login cookie: httpOnly, SameSite=Lax, Path=/, one hour', loginSet.replace(/=[^;]+/, '=…'))
    ok(cleared(L.status, 'mc_admin_session') && cleared(L.status, 'mc_treasury_auth') && cleared(L.status, 'mc_treasury_login_pending'), 'login: clears the Google session, step-up and pending cookies')
    setEnv({ AUTH_COOKIE_SECURE: 'true' })
    const Ls = await login(north.id, TN)
    ok(/;\s*Secure/i.test(Ls.status.cookies.find((c) => c.startsWith('mc_treasury_login=')) || ''), 'login cookie: Secure when cookies are secure (production or AUTH_COOKIE_SECURE)')
    setEnv({ AUTH_COOKIE_SECURE: undefined })
    r = await call(status.GET, 'GET', '/api/auth/treasury/status?sid=' + L.challenge.body.sid, { cookie: 'mc_treasury_login_pending=' + cookieValue(L.challenge, 'mc_treasury_login_pending') })
    ok(r.body?.status === 'expired' && !cookieValue(r, 'mc_treasury_login'), 'login: collected once')
    const LOGIN = 'mc_treasury_login=' + L.cookie
    const LW = await login(west.id, TN)
    const LOGIN_WEST = 'mc_treasury_login=' + LW.cookie
    ok(!!LW.cookie, 'one Treasury, two campuses: signing in from West works too')

    r = await call(adminSession.GET, 'GET', '/api/auth/admin-session', { cookie: LOGIN })
    ok(r.body?.authenticated === true && r.body.provider === 'treasury' && r.body.role === 'campus_treasury' && r.body.isSuperAdmin === false && r.body.campusId === north.id && r.body.email === null, 'admin-session: reports the Treasury login (provider treasury)', JSON.stringify(r.body).slice(0, 160))
    ok(JSON.stringify([...(r.body?.campusScopes ?? [])].sort()) === JSON.stringify([String(north.id), String(west.id)].sort()), 'admin-session: lists every campus with the signer Treasury (North and West)', JSON.stringify(r.body?.campusScopes))
    r = await call(adminSession.GET, 'GET', '/api/auth/admin-session', {})
    ok(r.body?.authenticated === false, 'admin-session: no session → not authenticated')

    // --- Authorization matrix ------------------------------------------------------------------
    const P: Record<string, Who> = { super: { token: SUPER }, google: { token: ADVISOR }, treasury: { cookie: LOGIN }, none: {} }
    const is2xx = (s: number) => s >= 200 && s < 300
    const denied = (s: number) => s === 401 || s === 403 || s === 404
    type Row = { label: string; run: (who: Who) => Promise<Res>; expect: Record<string, (s: number, r: Res) => boolean> }
    const allow = (s: number) => is2xx(s)
    const deny = (s: number) => s === 403 || s === 404
    const deny403 = (s: number) => s === 403
    const unauth = (s: number) => s === 401
    const cid = (id: number) => ({ id: String(id) })
    let seq = 0
    const rows: Row[] = [
      { label: 'GET campuses', run: (w) => call(campuses.GET, 'GET', '/api/admin/campuses', w), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST campus (create)', run: (w) => call(campuses.POST, 'POST', '/api/admin/campuses', w, { name: 'New ' + ++seq, code: 'NEW' + seq }), expect: { super: allow, google: deny403, treasury: deny403, none: unauth } },
      { label: 'GET campus North', run: (w) => call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, w, undefined, cid(north.id)), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'GET campus South', run: (w) => call(campusOne.GET, 'GET', '/api/admin/campuses/' + south.id, w, undefined, cid(south.id)), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'PATCH campus North (name)', run: (w) => call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, w, { name: 'North Campus' }, cid(north.id)), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'PATCH campus South (name)', run: (w) => call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + south.id, w, { name: 'South Campus' }, cid(south.id)), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'PATCH campus North with treasuryAddress', run: (w) => call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, w, { treasuryAddress: TSA }, cid(north.id)), expect: { super: (s) => s === 400, google: (s) => s === 400 || s === 403, treasury: (s) => s === 400 || s === 403, none: unauth } },
      { label: 'DELETE campus North', run: (w) => call(campusOne.DELETE, 'DELETE', '/api/admin/campuses/' + north.id, w, undefined, cid(north.id)), expect: { super: (s) => s === 405, google: (s) => s === 405, treasury: (s) => s === 405, none: (s) => s === 401 || s === 405 } },
      { label: 'POST campus North archive', run: (w) => call(campusArchive.POST, 'POST', '/api/admin/campuses/' + north.id + '/archive', w, undefined, cid(north.id)), expect: { treasury: deny403, none: unauth } },
      { label: 'POST campus North unarchive', run: (w) => call(campusUnarchive.POST, 'POST', '/api/admin/campuses/' + north.id + '/unarchive', w, undefined, cid(north.id)), expect: { treasury: deny403, none: unauth } },
      { label: 'PUT campus North Treasury', run: (w) => call(campusTreasury.PUT, 'PUT', '/api/admin/campuses/' + north.id + '/treasury', w, { treasuryAddress: TNA }, cid(north.id)), expect: { super: allow, google: deny403, treasury: deny403, none: unauth } },
      { label: 'DELETE campus North Treasury', run: (w) => call(campusTreasury.DELETE, 'DELETE', '/api/admin/campuses/' + north.id + '/treasury', w, undefined, cid(north.id)), expect: { super: (s) => s === 405, google: (s) => s === 405 || s === 403, treasury: (s) => s === 405 || s === 403, none: (s) => s === 401 || s === 405 } },
      { label: 'GET departments North', run: (w) => call(departments.GET, 'GET', '/api/admin/departments?campusId=' + north.id, w), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST department North', run: (w) => call(departments.POST, 'POST', '/api/admin/departments', w, { campusId: north.id, name: 'Dept ' + ++seq, code: 'D' + seq }), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST department South', run: (w) => call(departments.POST, 'POST', '/api/admin/departments', w, { campusId: south.id, name: 'Dept ' + ++seq, code: 'D' + seq }), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'PATCH department South', run: (w) => call(deptOne.PATCH, 'PATCH', '/api/admin/departments/' + deptS.id, w, { name: 'Mathematics' }, cid(deptS.id)), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'GET courses North', run: (w) => call(courses.GET, 'GET', '/api/admin/courses?campusId=' + north.id, w), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST course North', run: (w) => call(courses.POST, 'POST', '/api/admin/courses', w, { departmentId: deptN.id, name: 'Course ' + ++seq, code: 'C' + seq, credits: 3 }), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST course South', run: (w) => call(courses.POST, 'POST', '/api/admin/courses', w, { departmentId: deptS.id, name: 'Course ' + ++seq, code: 'C' + seq, credits: 3 }), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'PATCH course North', run: (w) => call(courseOne.PATCH, 'PATCH', '/api/admin/courses/' + courseN.id, w, { credits: 4 }, cid(courseN.id)), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'PATCH course South', run: (w) => call(courseOne.PATCH, 'PATCH', '/api/admin/courses/' + courseS.id, w, { credits: 4 }, cid(courseS.id)), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'POST course North archive', run: (w) => call(courseArchive.POST, 'POST', '/api/admin/courses/' + courseN.id + '/archive', w, undefined, cid(courseN.id)), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST course North unarchive', run: (w) => call(courseUnarchive.POST, 'POST', '/api/admin/courses/' + courseN.id + '/unarchive', w, undefined, cid(courseN.id)), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'POST course South archive', run: (w) => call(courseArchive.POST, 'POST', '/api/admin/courses/' + courseS.id + '/archive', w, undefined, cid(courseS.id)), expect: { google: deny, treasury: deny, none: unauth } },
      { label: 'DELETE course North', run: (w) => call(courseOne.DELETE, 'DELETE', '/api/admin/courses/' + courseN.id, w, undefined, cid(courseN.id)), expect: { super: (s) => s === 405, google: (s) => s === 405, treasury: (s) => s === 405, none: (s) => s === 401 || s === 405 } },
      { label: 'GET badge requests North', run: (w) => call(requests.GET, 'GET', '/api/badge-requests?campusId=' + north.id, w), expect: { super: allow, google: allow, treasury: allow, none: unauth } },
      { label: 'GET badge requests South', run: (w) => call(requests.GET, 'GET', '/api/badge-requests?campusId=' + south.id, w), expect: { super: allow, google: deny, treasury: deny, none: unauth } },
      { label: 'GET students North', run: (w) => call(studentsRoute.GET, 'GET', '/api/students?campusId=' + north.id, w), expect: { super: allow, google: allow, treasury: deny403, none: unauth } },
      { label: 'GET Treasury overview', run: (w) => call(treasuryRoute.GET, 'GET', '/api/treasury?campusId=' + north.id, w), expect: { treasury: deny403, none: unauth } },
      { label: 'POST Treasury seeds', run: (w) => call(seeds.POST, 'POST', '/api/treasury/seeds', w, { campusId: north.id }), expect: { treasury: deny403, none: unauth } },
      { label: 'GET chain status', run: (w) => call(chain.GET, 'GET', '/api/admin/badge-requests/chain?campusId=' + north.id, w), expect: { treasury: deny403, none: unauth } },
      { label: 'GET university sign-ups', run: (w) => call(signups.GET, 'GET', '/api/university-signups', w), expect: { super: allow, google: deny403, treasury: deny403, none: unauth } },
      { label: 'POST approve university', run: (w) => call(approveUni.POST, 'POST', '/api/approve-university', w, { signupId: 'x' }), expect: { google: deny403, treasury: deny403, none: unauth } },
      { label: 'POST reject university', run: (w) => call(rejectUni.POST, 'POST', '/api/reject-university', w, { signupId: 'x' }), expect: { google: deny403, treasury: deny403, none: unauth } },
      { label: 'POST update transcript', run: (w) => call(transcript.POST, 'POST', '/api/update-transcript', w, {}), expect: { treasury: deny403, none: unauth } },
      { label: 'POST curriculum course', run: (w) => call(curriculum.POST, 'POST', '/api/curriculum/courses', w, {}), expect: { treasury: deny403, none: unauth } },
      { label: 'POST step-up challenge (Google only)', run: (w) => call(challenge.POST, 'POST', '/api/auth/treasury/challenge', w, { campusId: north.id }), expect: { super: allow, google: allow, treasury: deny403, none: unauth } },
    ]
    for (const row of rows) {
      for (const [who, check] of Object.entries(row.expect)) {
        const res = await row.run(P[who])
        ok(check(res.status, res), 'matrix: ' + row.label + ' as ' + who + ' → ' + res.status, res.status >= 400 ? String(res.body?.error ?? '').slice(0, 70) : '')
      }
    }
    void denied
    ok((await catalog.getCampus(north.id)).treasuryAddress === TNA, 'matrix: North Treasury address unchanged by the non-super-admin attempts')
    r = await call(campuses.GET, 'GET', '/api/admin/campuses', { cookie: LOGIN })
    const seen = ((r.body?.data ?? []) as Array<{ id: number }>).map((c) => c.id)
    ok(seen.length === 2 && seen.includes(north.id) && seen.includes(west.id) && !seen.includes(south.id), 'Treasury login: the campus list holds every campus with the signer Treasury (North and West), not South', JSON.stringify(seen))
    r = await call(campuses.GET, 'GET', '/api/admin/campuses', { token: ADVISOR })
    const seenG = ((r.body?.data ?? []) as Array<{ id: number }>).map((c) => c.id)
    ok(seenG.length === 1 && seenG[0] === north.id, 'Google university admin: the campus list holds only the scoped campus', JSON.stringify(seenG))
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + west.id, { cookie: LOGIN }, undefined, cid(west.id))
    ok(r.status === 200, 'signer matches A (North) and B (West): the login started from North reads West → ' + r.status)
    r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + west.id, { cookie: LOGIN }, { name: 'West Campus' }, cid(west.id))
    ok(r.status === 200, 'signer matches A and B: edits West → ' + r.status)
    r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { cookie: LOGIN_WEST }, { name: 'North Campus' }, cid(north.id))
    ok(r.status === 200, 'signer matches A and B: the login started from West edits North → ' + r.status)
    r = await call(departments.POST, 'POST', '/api/admin/departments', { cookie: LOGIN }, { campusId: west.id, name: 'West Dept', code: 'WD' })
    ok(r.status === 201, 'signer matches A and B: adds a department on West → ' + r.status + ' ' + (r.body?.error ?? ''))
    const deptW = r.body?.data?.id as number
    r = await call(courses.POST, 'POST', '/api/admin/courses', { cookie: LOGIN }, { departmentId: deptW, name: 'West Course', code: 'WC101', credits: 3 })
    ok(r.status === 201, 'signer matches A and B: adds a course on West → ' + r.status)
    const courseW = r.body?.data?.id as number
    r = await call(courseArchive.POST, 'POST', '/api/admin/courses/' + courseW + '/archive', { cookie: LOGIN }, undefined, cid(courseW))
    ok(r.status === 200, 'signer matches A and B: archives a course on West → ' + r.status)
    r = await call(requests.GET, 'GET', '/api/badge-requests?campusId=' + west.id, { cookie: LOGIN })
    ok(r.status === 200, 'signer matches A and B: views West badge requests → ' + r.status)
    r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { cookie: LOGIN }, { name: 'North Campus Main' }, cid(north.id))
    ok(r.status === 200 && r.body.data.name === 'North Campus Main', 'Treasury login: edits its campus name')
    r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { token: ADVISOR }, { name: 'North Campus' }, cid(north.id))
    ok(r.status === 200 && r.body.data.name === 'North Campus', 'Google university admin: edits its scoped campus name')

    // Course archive: a soft flag; no delete route.
    const made = await call(courses.POST, 'POST', '/api/admin/courses', { cookie: LOGIN }, { departmentId: deptN.id, name: 'Data Structures', code: 'CS201', credits: 4 })
    ok(made.status === 201 && made.body.data.code === 'CS201', 'Treasury login: adds a course')
    const madeId = made.body?.data?.id as number
    r = await call(courseOne.PATCH, 'PATCH', '/api/admin/courses/' + madeId, { cookie: LOGIN }, { name: 'Data Structures I' }, cid(madeId))
    ok(r.status === 200 && r.body.data.name === 'Data Structures I', 'Treasury login: edits the course')
    r = await call(courseArchive.POST, 'POST', '/api/admin/courses/' + madeId + '/archive', { cookie: LOGIN }, undefined, cid(madeId))
    ok(r.status === 200 && !!r.body.data.archivedAt, 'Treasury login: archives the course (archivedAt set)')
    r = await call(courses.GET, 'GET', '/api/admin/courses?campusId=' + north.id, { cookie: LOGIN })
    ok(!((r.body?.data ?? []) as Array<{ id: number }>).some((c) => c.id === madeId), 'archived course is hidden from the default list')
    r = await call(courses.GET, 'GET', '/api/admin/courses?campusId=' + north.id + '&includeArchived=true', { cookie: LOGIN })
    ok(((r.body?.data ?? []) as Array<{ id: number }>).some((c) => c.id === madeId), 'archived course is kept (shown with includeArchived)')
    r = await call(courseOne.DELETE, 'DELETE', '/api/admin/courses/' + madeId, { cookie: LOGIN }, undefined, cid(madeId))
    ok(r.status === 405 && String(r.body?.error).startsWith('Deleting is not permitted.'), 'course DELETE → 405 "Deleting is not permitted."', String(r.body?.error))
    ok((await catalog.getCourse(madeId)).id === madeId, 'the course row is still there')

    // Badge requests: view, verify, Approve and Record seal with the Treasury login alone.
    let q = await call(requests.POST, 'POST', '/api/badge-requests', { token: ADVISOR }, { campusId: north.id, studentRowId: sA.id, walletAddress: studentA, walletVerified: true })
    ok(q.status === 201, 'Google university admin: records a badge request on its campus → 201', String(q.status))
    const hashA = q.body?.data?.requestHash as string
    q = await call(requests.POST, 'POST', '/api/badge-requests', { cookie: LOGIN }, { campusId: north.id, studentRowId: sB.id, walletAddress: studentB, walletVerified: true })
    ok(q.status === 403 && q.body.error === TREASURY_LOGIN_NOT_ALLOWED_MESSAGE, 'Treasury login: recording a new request is not part of its scope → 403', String(q.status))
    q = await call(requests.POST, 'POST', '/api/badge-requests', { token: SUPER }, { campusId: north.id, studentRowId: sB.id, walletAddress: studentB, walletVerified: true })
    const hashB = q.body?.data?.requestHash as string
    q = await call(requests.POST, 'POST', '/api/badge-requests', { token: SUPER }, { campusId: south.id, studentRowId: sC.id, walletAddress: studentC, walletVerified: true })
    const hashC = q.body?.data?.requestHash as string
    r = await call(verify.POST, 'POST', '/api/badge-requests/verify', { cookie: LOGIN }, { campusId: north.id, requestHash: hashA })
    ok(r.status === 200, 'Treasury login: verifies a request on its campus → 200', String(r.status) + ' ' + (r.body?.error ?? ''))
    r = await call(verify.POST, 'POST', '/api/badge-requests/verify', { cookie: LOGIN }, { campusId: south.id, requestHash: hashC })
    ok(deny(r.status), 'signer matches North, request is for South: verify → ' + r.status)
    r = await call(requests.GET, 'GET', '/api/badge-requests?campusId=' + north.id, { cookie: LOGIN })
    ok(r.status === 200 && r.body.data.treasuryAuth?.authorized === true, 'Treasury login: list says Approve is authorized (the login is the Treasury proof)', JSON.stringify(r.body?.data?.treasuryAuth))
    const approveBody = (campusId: number, hash: string, courseId: number) => ({ campusId, requestHash: hash, courseId, term: 'Fall 2026', sessionAsa: 7 })
    r = await call(approve.POST, 'POST', '/api/badge-requests/approve', { cookie: LOGIN }, approveBody(south.id, hashC, courseS.id))
    ok(deny(r.status), 'signer matches North, request is for South: Approve → ' + r.status)
    r = await call(approve.POST, 'POST', '/api/badge-requests/approve', { cookie: LOGIN }, approveBody(north.id, hashA, courseN.id))
    ok(r.status === 201 && r.body.data.status === 'seal_queued' && r.body.data.unsignedTxns?.length === 2, 'Treasury login: Approve on its campus → 201, unsigned seal group of 2 (not signed)', String(r.status) + ' ' + (r.body?.error ?? ''))
    const issA = r.body?.data?.id as number
    ok(r.body?.data?.approvedBy === undefined || r.body.data.approvedBy === 'treasury:' + TNA, 'Treasury login: audit actor is treasury:<address>', String(r.body?.data?.approvedBy))
    r = await call(requestOne.GET, 'GET', '/api/badge-requests/' + issA, { cookie: LOGIN }, undefined, cid(issA))
    ok(r.status === 200 && Array.isArray(r.body.data.unsignedTxns), 'Treasury login: views the issuance with its unsigned group', String(r.status))
    r = await call(requestOne.GET, 'GET', '/api/badge-requests/' + issA, { cookie: LOGIN_WEST }, undefined, cid(issA))
    ok(r.status === 200, 'West login (same Treasury) views a North issuance → ' + r.status)
    const TXID = 'B'.repeat(52)
    r = await call(sealed.POST, 'POST', '/api/badge-requests/' + issA + '/sealed', { cookie: LOGIN_WEST }, { txId: TXID }, cid(issA))
    ok(r.status !== 403 && r.status !== 404, 'West login (same Treasury) is in scope for North Record seal → ' + r.status)
    r = await call(sealed.POST, 'POST', '/api/badge-requests/' + issA + '/sealed', { cookie: LOGIN }, { txId: TXID }, cid(issA))
    ok(r.status === 200 && r.body.data.status === 'sealed', 'Treasury login: Record seal on its campus → 200', String(r.status) + ' ' + (r.body?.error ?? ''))
    r = await call(approve.POST, 'POST', '/api/badge-requests/approve', { cookie: LOGIN }, approveBody(north.id, hashB, courseN.id))
    const issB = r.body?.data?.id as number
    r = await call(release.POST, 'POST', '/api/badge-requests/' + issB + '/release', { cookie: LOGIN }, undefined, cid(issB))
    ok(r.status === 200 && r.body.data.status === 'released', 'Treasury login: releases an unsigned seal group on its campus → 200', String(r.status) + ' ' + (r.body?.error ?? ''))

    // Google precedence: with a Google token the login cookie is ignored, so the step-up gating stays.
    r = await call(approve.POST, 'POST', '/api/badge-requests/approve', { token: ADVISOR, cookie: LOGIN }, approveBody(north.id, hashB, courseN.id))
    ok(r.status === 403 && r.body.error === TREASURY_AUTH_REQUIRED_MESSAGE, 'Google precedence: Google admin with a Treasury login cookie still needs the step-up → 403 prompt', String(r.status))
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { token: 'not.a-valid-token', cookie: LOGIN }, undefined, cid(north.id))
    ok(r.status === 401, 'Google precedence: an invalid Google token is not rescued by the login cookie → 401', String(r.status))

    // Login revalidation on every request: the scope is recomputed.
    await catalog.setCampusTreasury(west.id, { treasuryAddress: TX.addr.toString() }, 'admin@example.edu', 'testnet')
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + west.id, { cookie: LOGIN }, undefined, cid(west.id))
    ok(deny(r.status), "changing B's (West) Treasury drops B from the login → " + r.status)
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: LOGIN }, undefined, cid(north.id))
    ok(r.status === 200, "changing B's Treasury: A (North) stays in scope → " + r.status)
    r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + west.id, { cookie: LOGIN }, { name: 'West Campus' }, cid(west.id))
    ok(deny(r.status), "changing B's Treasury: cannot edit B → " + r.status)
    await catalog.setCampusTreasury(west.id, { treasuryAddress: TNA }, 'admin@example.edu', 'testnet')
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + west.id, { cookie: LOGIN }, undefined, cid(west.id))
    ok(deny(r.status), 'L2: B gets the Treasury back (A to B to A): the old login does not get B back → ' + r.status)
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: LOGIN }, undefined, cid(north.id))
    ok(r.status === 200, 'L2: A to B to A on B: A stays in scope for the old login → ' + r.status)
    const Lback = await login(north.id, TN)
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + west.id, { cookie: 'mc_treasury_login=' + Lback.cookie }, undefined, cid(west.id))
    ok(r.status === 200, 'L2: a new login after B got the Treasury back covers B → ' + r.status)
    await catalog.archiveCampus(west.id)
    await catalog.unarchiveCampus(west.id)
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + west.id, { cookie: 'mc_treasury_login=' + Lback.cookie }, undefined, cid(west.id))
    ok(deny(r.status), 'L2: B archived and unarchived: the old login does not get B back → ' + r.status)

    await catalog.setCampusTreasury(north.id, { treasuryAddress: TX.addr.toString() }, 'admin@example.edu', 'testnet')
    await catalog.setCampusTreasury(west.id, { treasuryAddress: TX.addr.toString() }, 'admin@example.edu', 'testnet')
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: LOGIN }, undefined, cid(north.id))
    ok(r.status === 401, 'Treasury changed on every campus of the login → 401 (sign in again)', String(r.status))
    r = await call(adminSession.GET, 'GET', '/api/auth/admin-session', { cookie: LOGIN })
    ok(r.body?.authenticated === false, 'Treasury changed on every campus → admin-session not authenticated')
    await catalog.setCampusTreasury(north.id, { treasuryAddress: TNA }, 'admin@example.edu', 'testnet')
    await catalog.setCampusTreasury(west.id, { treasuryAddress: TNA }, 'admin@example.edu', 'testnet')
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: LOGIN.slice(0, -2) + 'xx' }, undefined, cid(north.id))
    ok(r.status === 401, 'tampered login cookie → 401', String(r.status))
    const Lwest2 = await login(north.id, TN)
    await call(campusArchive.POST, 'POST', '/api/admin/campuses/' + west.id + '/archive', { token: SUPER }, undefined, cid(west.id))
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + west.id, { cookie: 'mc_treasury_login=' + Lwest2.cookie }, undefined, cid(west.id))
    ok(deny(r.status), 'campus B archived after login → B dropped → ' + r.status)
    r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: 'mc_treasury_login=' + Lwest2.cookie }, undefined, cid(north.id))
    ok(r.status === 200, 'campus B archived: A stays in scope → ' + r.status)
    await call(campusArchive.POST, 'POST', '/api/admin/campuses/' + north.id + '/archive', { token: SUPER }, undefined, cid(north.id))
    r = await call(campuses.GET, 'GET', '/api/admin/campuses', { cookie: 'mc_treasury_login=' + Lwest2.cookie })
    ok(r.status === 401, 'every campus of the login archived → 401', String(r.status))
    await call(campusUnarchive.POST, 'POST', '/api/admin/campuses/' + north.id + '/unarchive', { token: SUPER }, undefined, cid(north.id))
    r = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: west.id })
    ok(r.status === 404 && r.body.error === 'Choose a campus from the list.', 'L3: login challenge for an archived campus → same 404', String(r.status))


    // --- QA L1, L2, L4, demo read-only, and protocol v2 purpose binding -------------------------
    {
      const L1 = await login(north.id, TN)
      const LC = 'mc_treasury_login=' + L1.cookie
      const code0 = (await catalog.getCampus(north.id)).code
      r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { cookie: LC }, { code: 'NX1' }, cid(north.id))
      ok(r.status === 403 && r.body?.error === 'Only a super admin can change a campus code.', 'L1: Treasury login changing a campus code → 403 with the super-admin text', r.status + ' ' + JSON.stringify(r.body))
      r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { token: ADVISOR }, { code: 'NX2' }, cid(north.id))
      ok(r.status === 403 && r.body?.error === 'Only a super admin can change a campus code.', 'L1: scoped Google admin changing a campus code → 403', r.status + ' ' + JSON.stringify(r.body))
      r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { token: SUPER }, { code: code0 }, cid(north.id))
      ok(r.status === 200, 'L1: super admin may set the campus code → 200', String(r.status))

      setEnv({ DEMO_READ_ONLY: 'true' })
      r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { cookie: LC }, { name: 'North Campus' }, cid(north.id))
      ok(r.status === 503, 'demo read-only: Treasury login editing a campus → 503', String(r.status))
      r = await call(campusOne.PATCH, 'PATCH', '/api/admin/campuses/' + north.id, { token: ADVISOR }, { name: 'North Campus' }, cid(north.id))
      ok(r.status === 503, 'demo read-only: scoped Google admin editing a campus → 503', String(r.status))
      setEnv({ DEMO_READ_ONLY: undefined })

      const studentsId = await import('../../app/api/students/[id]/route')
      const studentsImport = await import('../../app/api/students/import/route')
      const seeds = await import('../../app/api/treasury/seeds/route')
      const approveRoute = await import('../../app/api/badge-requests/approve/route')
      for (const [label, fn, path] of [
        ['students', studentsRoute.DELETE, '/api/students'],
        ['students/[id]', studentsId.DELETE, '/api/students/1'],
        ['students/import', studentsImport.DELETE, '/api/students/import'],
      ] as const) {
        r = await call(fn, 'DELETE', path, { token: SUPER }, undefined, { id: '1' })
        ok(r.status === 405 && r.body?.error === 'Deleting is not permitted. Archive the student instead.', 'L4: DELETE ' + label + ' → 405 "Deleting is not permitted. Archive the student instead."', r.status + ' ' + JSON.stringify(r.body))
      }
      for (const [label, fn, path] of [
        ['treasury/seeds', seeds.DELETE, '/api/treasury/seeds'],
        ['badge-requests/approve', approveRoute.DELETE, '/api/badge-requests/approve'],
      ] as const) {
        r = await call(fn, 'DELETE', path, { token: SUPER })
        ok(r.status === 405 && r.body?.error === 'Deleting is not permitted.', 'L4: DELETE ' + label + ' → 405 "Deleting is not permitted."', r.status + ' ' + JSON.stringify(r.body))
      }

      // L2: logout ends the server-side login; a copy of the cookie fails afterwards.
      r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: LC }, undefined, cid(north.id))
      ok(r.status === 200, 'L2: copied login cookie works before logout → 200', String(r.status))
      await logout.POST(new NextRequest('http://localhost/auth/logout', { method: 'POST', headers: { origin: 'http://localhost', cookie: LC } }))
      r = await call(campusOne.GET, 'GET', '/api/admin/campuses/' + north.id, { cookie: LC }, undefined, cid(north.id))
      ok(r.status === 401, 'L2: copied login cookie after logout → 401', String(r.status))
      r = await call(adminSession.GET, 'GET', '/api/auth/admin-session', { cookie: LC })
      ok(r.body?.authenticated === false, 'L2: copied login cookie after logout → admin-session not authenticated')

      // v2: purpose binding, v1 refusal, body without purpose.
      const chL = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', {}, { purpose: 'login', campusId: north.id })
      const stepMsg = buildTreasuryAuthMessage(ORIGIN, north.id, chL.body.treasury, chL.body.sid, chL.body.nonce, 'step-up')
      r = await call(callback.POST, 'POST', '/api/auth/treasury/callback', {}, { v: 2, sid: chL.body.sid, nonce: chL.body.nonce, address: TNA, signature: sign(stepMsg, TN.sk) })
      ok(r.status === 401, 'v2: a step-up signature on a login row → 401', String(r.status))
      const loginMsg = buildTreasuryAuthMessage(ORIGIN, north.id, chL.body.treasury, chL.body.sid, chL.body.nonce, 'login')
      r = await call(callback.POST, 'POST', '/api/auth/treasury/callback', {}, { v: 1, sid: chL.body.sid, nonce: chL.body.nonce, address: TNA, signature: sign(loginMsg, TN.sk) })
      ok(r.status === 400 && r.body?.error === 'Update mC Manager to the latest version.', 'v2: a v1 callback → 400 "Update mC Manager to the latest version."', r.status + ' ' + JSON.stringify(r.body))
      r = await call(callback.POST, 'POST', '/api/auth/treasury/callback', {}, { v: 2, sid: chL.body.sid, nonce: chL.body.nonce, address: TNA, signature: sign(loginMsg, TN.sk), purpose: 'step-up' })
      ok(r.status === 200, 'v2: login callback body without purpose (extra purpose field ignored) → 200', String(r.status))

      const chS = await call(challenge.POST, 'POST', '/api/auth/treasury/challenge', { token: SUPER }, { campusId: north.id })
      ok(chS.status === 200, 'v2: step-up challenge → 200', String(chS.status))
      const lMsg = buildTreasuryAuthMessage(ORIGIN, north.id, chS.body.treasury, chS.body.sid, chS.body.nonce, 'login')
      r = await call(callback.POST, 'POST', '/api/auth/treasury/callback', {}, { v: 2, sid: chS.body.sid, nonce: chS.body.nonce, address: TNA, signature: sign(lMsg, TN.sk) })
      ok(r.status === 401, 'v2: a login signature on a step-up row → 401', String(r.status))
      const sMsg = buildTreasuryAuthMessage(ORIGIN, north.id, chS.body.treasury, chS.body.sid, chS.body.nonce, 'step-up')
      r = await call(callback.POST, 'POST', '/api/auth/treasury/callback', {}, { v: 2, sid: chS.body.sid, nonce: chS.body.nonce, address: TNA, signature: sign(sMsg, TN.sk) })
      ok(r.status === 200, 'v2: step-up callback body without purpose → 200', String(r.status))
    }
    // Logout and the login page.
    const out = await logout.POST(new NextRequest('http://localhost/auth/logout', { method: 'POST', headers: { origin: 'http://localhost', cookie: LOGIN } }))
    const outCookies = out.headers.getSetCookie()
    ok(outCookies.some((c) => c.startsWith('mc_treasury_login=;') || (c.startsWith('mc_treasury_login=') && /Max-Age=0/i.test(c))) && outCookies.some((c) => c.startsWith('mc_treasury_login_pending=')), 'logout clears mc_treasury_login and the pending cookie', outCookies.map((c) => c.split(';')[0]).join(' | '))
    const lp = await loginPage.GET(new NextRequest('http://localhost/auth/login', { headers: { cookie: LOGIN } }))
    ok(lp.status >= 300 && lp.status < 400 && /\/university-admin$/.test(lp.headers.get('location') || ''), 'login page: a valid Treasury login goes to /university-admin', String(lp.status) + ' ' + lp.headers.get('location'))
    const lp2 = await loginPage.GET(new NextRequest('http://localhost/auth/login'))
    const html = await lp2.text()
    ok(html.includes('Sign in with mC Badge Manager App (campus Treasury)') && html.includes('/auth/treasury-login'), 'login page: offers "Sign in with mC Badge Manager App (campus Treasury)"')

    // Middleware: the outer gate.
    const mw = async (path: string, who: Who, method = 'GET') => {
      const headers: Record<string, string> = {}
      if (who.token) headers['x-metacampus-admin-token'] = who.token
      if (who.cookie) headers.cookie = who.cookie
      const res = await middleware(new NextRequest('http://localhost' + path, { method, headers }))
      return { status: res.status, location: res.headers.get('location'), next: res.headers.get('x-middleware-next') === '1', body: res.status >= 400 ? await res.json().catch(() => null) : null }
    }
    let m = await mw('/api/admin/courses', { cookie: LOGIN })
    ok(m.next, 'middleware: Treasury login reaches /api/admin/courses')
    m = await mw('/api/badge-requests/approve', { cookie: LOGIN }, 'POST')
    ok(m.next, 'middleware: Treasury login reaches /api/badge-requests/approve')
    m = await mw('/api/students', { cookie: LOGIN })
    ok(m.status === 403 && m.body?.error === TREASURY_LOGIN_NOT_ALLOWED_MESSAGE, 'middleware: Treasury login on /api/students → 403', String(m.status))
    m = await mw('/api/university-signups', { cookie: LOGIN })
    ok(m.status === 403, 'middleware: Treasury login on a super-admin API → 403', String(m.status))
    m = await mw('/api/admin/campuses', {})
    ok(m.status === 401, 'middleware: no session → 401', String(m.status))
    m = await mw('/university-admin', { cookie: LOGIN })
    ok(m.next, 'middleware: Treasury login opens /university-admin')
    m = await mw('/university-admin/academics', { cookie: LOGIN })
    ok(m.next, 'middleware: Treasury login opens /university-admin/academics')
    m = await mw('/university-admin/students', { cookie: LOGIN })
    ok(m.status >= 300 && m.status < 400 && /\/university-admin$/.test(m.location || ''), 'middleware: Treasury login on Students page → back to /university-admin', m.location || '')
    m = await mw('/super-admin', { cookie: LOGIN })
    ok(m.status >= 300 && m.status < 400 && /super_admin_required/.test(m.location || ''), 'middleware: Treasury login on /super-admin → unauthorized', m.location || '')
    setEnv({ DEMO_READ_ONLY: 'true' })
    m = await mw('/api/admin/courses', { cookie: LOGIN }, 'POST')
    ok(m.next, 'DEMO_READ_ONLY: catalog writes stay open for a Treasury login, as for every admin (existing demo rule)', String(m.status))
    m = await mw('/api/admin/campuses/' + north.id + '/treasury', { cookie: LOGIN }, 'PUT')
    ok(m.status === 503, 'DEMO_READ_ONLY: a Treasury address write → 503', String(m.status))
    m = await mw('/api/badge-requests/approve', { cookie: LOGIN }, 'POST')
    ok(m.status === 503, 'DEMO_READ_ONLY: a Treasury login Approve → 503', String(m.status))
    m = await mw('/api/admin/courses', { cookie: LOGIN })
    ok(m.next, 'DEMO_READ_ONLY: reads still pass')
    setEnv({ DEMO_READ_ONLY: undefined })

    ok([...hosts].every((h) => h === '192.0.2.10'), 'no network: every chain read went to the stub at 192.0.2.10', [...hosts].join(','))
  } finally {
    globalThis.fetch = realFetch
  }
}


// --- Server-side Treasury login store on Postgres and SQLite (quoted camelCase columns) ------------
async function loginStoreChecks() {
  const label = backendLabel()
  const t = await openTestDb(work, 'login-store.db')
  const db = t.db
  const catalog = new AcademicStructureRepo(db)
  const sessions = new TreasuryAuthSessionRepo(db)
  const logins = new TreasuryLoginSessionRepo(db)
  const T1 = algosdk.generateAccount().addr.toString()
  const T2 = algosdk.generateAccount().addr.toString()
  const a = await catalog.createCampus({ name: 'Store A', code: 'STA' })
  const b = await catalog.createCampus({ name: 'Store B', code: 'STB' })
  await catalog.setCampusTreasury(a.id, { treasuryAddress: T1 }, 'admin@example.edu', 'testnet')
  await catalog.setCampusTreasury(b.id, { treasuryAddress: T1 }, 'admin@example.edu', 'testnet')
  const now = Date.now()
  const exp = Math.floor(now / 1000) + 3600

  // Create and check.
  const L1 = '1'.repeat(32)
  await logins.create(L1, T1, exp, now)
  ok(await logins.isActive(L1, T1, now), label + ': login store create, then isActive is true')
  ok(!(await logins.isActive(L1, T2, now)), label + ': isActive is false for another Treasury')
  ok(!(await logins.isActive('2'.repeat(32), T1, now)), label + ': isActive is false for an unknown loginId')
  ok(!(await logins.isActive(L1, T1, (exp + 1) * 1000)), label + ': isActive is false after expiry')
  const stored = await db.get<{ loginId: string; endedAt: string | null }>('SELECT "loginId", "endedAt" FROM treasury_login_sessions WHERE "loginId" = ?', [L1])
  ok(stored?.loginId === L1 && stored.endedAt === null, label + ': the login row is read back with camelCase keys', JSON.stringify(stored))
  let unchanged = await logins.unchangedCampuses(L1)
  ok(unchanged.has(a.id) && unchanged.has(b.id), label + ': campus scoping: both campuses are unchanged for a new login')

  // Campus scoping: B's Treasury changes, then comes back (A to B to A).
  await catalog.setCampusTreasury(b.id, { treasuryAddress: T2 }, 'admin@example.edu', 'testnet')
  unchanged = await logins.unchangedCampuses(L1)
  ok(unchanged.has(a.id) && !unchanged.has(b.id), label + ': campus scoping: changing B\'s Treasury drops B, A stays')
  await catalog.setCampusTreasury(b.id, { treasuryAddress: T1 }, 'admin@example.edu', 'testnet')
  unchanged = await logins.unchangedCampuses(L1)
  ok(unchanged.has(a.id) && !unchanged.has(b.id), label + ': campus scoping: B\'s Treasury back to A does not rejoin the old login')
  const L2 = '3'.repeat(32)
  await logins.create(L2, T1, exp, now)
  unchanged = await logins.unchangedCampuses(L2)
  ok(unchanged.has(a.id) && unchanged.has(b.id), label + ': campus scoping: a new login covers A and B again')
  await catalog.archiveCampus(a.id)
  await catalog.unarchiveCampus(a.id)
  unchanged = await logins.unchangedCampuses(L2)
  ok(!unchanged.has(a.id) && unchanged.has(b.id), label + ': campus scoping: A archived and unarchived leaves the old login')

  // Sign out.
  await logins.end(L1, now)
  ok(!(await logins.isActive(L1, T1, now)), label + ': sign out ends the login (isActive false)')
  ok(await logins.isActive(L2, T1, now), label + ': sign out of one login leaves another login active')

  // Challenge collection + login creation in one transaction.
  const mkVerified = async (sid: string) => {
    await sessions.create({ sid, nonce: 'b'.repeat(48), campusId: b.id, treasury: T1, origin: ORIGIN, adminTokenHash: 'h'.repeat(32), expiresAt: new Date(now + 300000).toISOString(), createdAt: new Date(now).toISOString(), purpose: 'login' } as any)
    await sessions.markLoginVerified(sid, T1, new Date(now).toISOString())
  }
  const statusOf = async (sid: string) => (await sessions.get(sid))?.status
  const collectAndCreate = (sid: string, loginId: string) =>
    db.transaction(async () => {
      if (!(await sessions.markCollected(sid))) return false
      await new TreasuryLoginSessionRepo(db).create(loginId, T1, exp, now, db)
      return true
    })

  const s1 = 'a1'.repeat(16)
  await mkVerified(s1)
  // Failure rollback: the snapshot insert fails after the challenge is collected.
  await db.run('ALTER TABLE treasury_login_campus_snapshot RENAME TO treasury_login_campus_snapshot_x')
  let threw = false
  try {
    await collectAndCreate(s1, '4'.repeat(32))
  } catch {
    threw = true
  }
  await db.run('ALTER TABLE treasury_login_campus_snapshot_x RENAME TO treasury_login_campus_snapshot')
  ok(threw, label + ': failure rollback: recording the login fails when its table is unavailable')
  ok((await statusOf(s1)) === 'verified', label + ': failure rollback: the approved challenge stays verified', String(await statusOf(s1)))
  ok(!(await db.get('SELECT "loginId" FROM treasury_login_sessions WHERE "loginId" = ?', ['4'.repeat(32)])), label + ': failure rollback: no partial login row is left')
  ok(await collectAndCreate(s1, '5'.repeat(32)), label + ': after the failure, the same approval can be collected')
  ok((await statusOf(s1)) === 'collected' && (await logins.isActive('5'.repeat(32), T1, now)), label + ': collection records the login and collects the challenge')
  ok(!(await collectAndCreate(s1, '6'.repeat(32))), label + ': an approval cannot be collected twice')
  ok(!(await db.get('SELECT "loginId" FROM treasury_login_sessions WHERE "loginId" = ?', ['6'.repeat(32)])), label + ': a second collection creates no login')

  // Concurrent double collection.
  const s2 = 'a2'.repeat(16)
  await mkVerified(s2)
  const results = await Promise.allSettled([collectAndCreate(s2, '7'.repeat(32)), collectAndCreate(s2, '8'.repeat(32))])
  const wins = results.filter((r) => r.status === 'fulfilled' && r.value === true).length
  const made = Number((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM treasury_login_sessions WHERE "loginId" IN (?, ?)', ['7'.repeat(32), '8'.repeat(32)]))?.n)
  ok(wins === 1 && made === 1 && (await statusOf(s2)) === 'collected', label + ': concurrent double collection: exactly one wins and one login is recorded', JSON.stringify({ results: results.map((r) => (r.status === 'fulfilled' ? r.value : String(r.reason))), made }))
  await t.close()
}

async function main() {
  console.log('backend: ' + backendLabel())
  setEnv({ AUTH_SESSION_SECRET: randomBytes(24).toString('hex'), ALGORAND_NETWORK: 'testnet', NEXT_PUBLIC_NETWORK: undefined, NEXT_PUBLIC_ALGORAND_NETWORK: undefined, CAMPUS_TREASURY_ADDRESSES: undefined, NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: undefined })
  await originChecks()
  await migrationChecks()
  await loginStoreChecks()
  if (backendLabel() === 'SQLite') await routeChecks()
  else console.log('(route checks run on the SQLite backend)')
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    setEnv(savedEnv)
    rmSync(work, { recursive: true, force: true })
    console.log(failures ? '\n' + failures + ' check(s) FAILED' : '\nAll ' + passes + ' checks passed')
    process.exit(failures ? 1 : 0)
  })
