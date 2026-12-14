/**
 * Checks for the campus Treasury address stored in the database (SQLite, or Postgres with
 * TEST_DB=pglite): migration, set and read, change with an audit row, resolution order
 * (campus row, then CAMPUS_TREASURY_ADDRESSES, then NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS), invalid
 * address and archived-campus refusals, university-admin scope (403) and the not-configured
 * message. On SQLite it also calls the /api/admin/campuses/:id/treasury route handlers in process
 * (anonymous 401, university admin 403, super admin 200, MainNet 409).
 *
 * No server, no network, no keys: the test addresses are encoded from fixed bytes.
 *
 *   node --import tsx scripts/admin/check-campus-treasury.ts               (SQLite)
 *   TEST_DB=pglite node --import tsx scripts/admin/check-campus-treasury.ts (embedded Postgres)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac, randomBytes } from 'node:crypto'
import algosdk from 'algosdk'
import { NextRequest } from 'next/server'
import { AcademicError, AcademicStructureRepo, ACADEMIC_SCHEMA_VERSION, ensureAcademicSchema } from '../../lib/academic-structure'
import { CAMPUS_TREASURY_SUPER_ADMIN_ONLY, withCampusScope } from '../../lib/admin-campus-scope'
import type { AdminSessionPayload } from '../../lib/admin-session-token'
import { ensurePostgresSchema, readPostgresSchemaVersion, POSTGRES_SCHEMA_VERSION } from '../../lib/storage/postgres-schema'
import type { PgSqlDb } from '../../lib/storage/sql-db'
import {
  TREASURY_NOT_CONFIGURED_MESSAGE,
  describeCampusTreasury,
  resolveCampusTreasury,
  treasuryAddressForCampus,
} from '../../lib/treasury'
import { backendLabel, openTestDb, EXPECTED_SCHEMA_VERSION } from './test-db'
import { isBlockedInReadOnly } from '../../lib/demo-mode'

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}
async function rejects(p: () => Promise<unknown> | unknown, status: number, label: string, message?: string | RegExp) {
  try {
    await p()
    ok(false, label, 'did not throw')
  } catch (e) {
    const msgOk =
      message === undefined ||
      (e instanceof AcademicError && (typeof message === 'string' ? e.message === message : message.test(e.message)))
    ok(e instanceof AcademicError && e.status === status && msgOk, label, e instanceof AcademicError ? `${e.status} ${e.message}` : String(e))
  }
}

/** A valid Algorand address from fixed bytes (no key pair is created). */
const addr = (n: number) => algosdk.encodeAddress(new Uint8Array(32).fill(n))
const A1 = addr(11)
const A2 = addr(22)
const ENV_MAP = addr(33)
const ENV_DEFAULT = addr(44)

const TREASURY_ENV = ['CAMPUS_TREASURY_ADDRESSES', 'NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS'] as const
const savedEnv = Object.fromEntries(TREASURY_ENV.map((k) => [k, process.env[k]]))
const setEnv = (map?: string, single?: string) => {
  if (map === undefined) delete process.env.CAMPUS_TREASURY_ADDRESSES
  else process.env.CAMPUS_TREASURY_ADDRESSES = map
  if (single === undefined) delete process.env.NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS
  else process.env.NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS = single
}

const session = (email: string, isSuperAdmin: boolean, campusScopes?: string[]): AdminSessionPayload => ({
  sub: email,
  email,
  name: email,
  role: isSuperAdmin ? 'super_admin' : 'university_admin',
  isSuperAdmin,
  campusScopes: isSuperAdmin ? null : campusScopes,
  provider: 'google',
  iat: 0,
  exp: 0,
} as AdminSessionPayload)

const work = mkdtempSync(join(tmpdir(), 'mc-campus-treasury-'))

async function main() {
  console.log(`backend: ${backendLabel()}`)
  setEnv()
  const t = await openTestDb(work)
  const repo = new AcademicStructureRepo(t.db)

  // --- Schema -------------------------------------------------------------------------------
  ok(
    (await t.schemaVersion()) === EXPECTED_SCHEMA_VERSION && ACADEMIC_SCHEMA_VERSION === 9 && POSTGRES_SCHEMA_VERSION === 11,
    `fresh schema is v${EXPECTED_SCHEMA_VERSION} (SQLite v9, Postgres v11)`
  )
  ok((await t.columns('campuses')).includes('treasuryAddress'), 'campuses has treasuryAddress')
  const histCols = await t.columns('campus_treasury_history')
  ok(
    ['campusId', 'oldAddress', 'newAddress', 'changedBy', 'changedAt', 'network'].every((c) => histCols.includes(c)),
    'campus_treasury_history has campusId, oldAddress, newAddress, changedBy, changedAt, network'
  )

  // --- Set, read, change, audit -------------------------------------------------------------
  const north = await repo.createCampus({ name: 'North Campus', code: 'NTH' })
  const south = await repo.createCampus({ name: 'South Campus', code: 'STH' })
  ok(north.treasuryAddress === null, 'a new campus has no stored Treasury address (null)')
  ok(treasuryAddressForCampus(north) === null, 'no stored address and no env → not configured (null)')
  const none = describeCampusTreasury(north)
  ok(none.address === null && none.source === null && none.message === TREASURY_NOT_CONFIGURED_MESSAGE, 'describe: not configured carries the message')
  ok(TREASURY_NOT_CONFIGURED_MESSAGE === 'Treasury not configured — super admin can set it in Campuses', 'not-configured message text')

  const first = await repo.setCampusTreasury(north.id, { treasuryAddress: `  ${A1}  ` }, 'admin@example.edu', 'testnet')
  ok(first.campus.treasuryAddress === A1, 'super admin sets the Treasury address (trimmed)')
  ok(
    first.change !== null && first.change.oldAddress === null && first.change.newAddress === A1 && first.change.changedBy === 'admin@example.edu' && first.change.network === 'testnet' && first.change.campusId === north.id,
    'first set writes one audit row (old null → new, actor, network)'
  )
  ok((await repo.getCampus(north.id)).treasuryAddress === A1, 'getCampus reads the stored address')
  ok((await repo.listCampuses()).find((c) => c.id === north.id)?.treasuryAddress === A1, 'listCampuses carries the stored address')

  const same = await repo.setCampusTreasury(north.id, { treasuryAddress: A1 }, 'admin@example.edu', 'testnet')
  ok(same.change === null && (await repo.listCampusTreasuryHistory(north.id)).length === 1, 'setting the same address again → no change, no extra audit row')

  const second = await repo.setCampusTreasury(north.id, { treasuryAddress: A2 }, 'other-admin@example.edu', 'testnet')
  ok(second.campus.treasuryAddress === A2 && second.change?.oldAddress === A1 && second.change?.newAddress === A2 && second.change?.changedBy === 'other-admin@example.edu', 'change writes an audit row with the old and new address and the actor')

  // All-zero address (AAAA…Y5HFKQ) is a valid encoding but never a usable Treasury.
  const ZERO = algosdk.encodeAddress(new Uint8Array(32))
  await rejects(() => repo.setCampusTreasury(north.id, { treasuryAddress: ZERO }, 'admin@example.edu', 'testnet'), 400, 'the all-zero address → 400', 'treasuryAddress cannot be the all-zero address')
  ok((await repo.getCampus(north.id)).treasuryAddress === A2, 'the all-zero refusal stored nothing')

  // Non-canonical final character: algosdk.isValidAddress accepts it, the round-trip does not.
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const nonCanonical = A1.slice(0, -1) + B32[B32.indexOf(A1.slice(-1)) ^ 1]
  ok(algosdk.encodeAddress(algosdk.decodeAddress(nonCanonical).publicKey) !== nonCanonical, 'fixture: the edited address does not round-trip', 'isValidAddress=' + algosdk.isValidAddress(nonCanonical))
  await rejects(() => repo.setCampusTreasury(north.id, { treasuryAddress: nonCanonical }, 'admin@example.edu', 'testnet'), 400, 'a non-canonical address (final base32 character) → 400', /canonical|valid Algorand address/)
  ok((await repo.getCampus(north.id)).treasuryAddress === A2 && (await repo.listCampusTreasuryHistory(north.id)).length === 2, 'the non-canonical refusal stored nothing')

  // Concurrent saves: each audit row records the address it actually replaced (read inside the transaction).
  {
    const conc = await repo.createCampus({ name: 'Concurrent Campus', code: 'CNC' })
    const addrs = [addr(51), addr(52), addr(53), addr(54), addr(55), addr(56)]
    await Promise.all(addrs.map((a, i) => repo.setCampusTreasury(conc.id, { treasuryAddress: a }, 'admin' + i + '@example.edu', 'testnet')))
    const hist = (await repo.listCampusTreasuryHistory(conc.id)).slice().reverse()
    const chained = hist.length === addrs.length && hist[0].oldAddress === null && hist.every((h, i) => i === 0 || h.oldAddress === hist[i - 1].newAddress)
    ok(chained && (await repo.getCampus(conc.id)).treasuryAddress === hist[hist.length - 1].newAddress, 'concurrent saves: six rows, each old address is the previous new address, and the last one is in use', hist.map((h) => (h.oldAddress ?? 'null').slice(0, 4) + '>' + h.newAddress.slice(0, 4)).join(' '))
  }
  const hist = await repo.listCampusTreasuryHistory(north.id)
  ok(hist.length === 2 && hist[0].newAddress === A2 && hist[1].newAddress === A1, 'history lists both changes, newest first')
  ok(typeof hist[0].id === 'number' && typeof hist[0].campusId === 'number', 'history ids are numbers on this backend')
  ok((await repo.listCampusTreasuryHistory(south.id)).length === 0, 'history is per campus')
  await rejects(() => repo.listCampusTreasuryHistory(999999), 404, 'history for a missing campus → 404')

  // --- Refusals -----------------------------------------------------------------------------
  await rejects(() => repo.setCampusTreasury(south.id, { treasuryAddress: 'NOT-AN-ADDRESS' }, 'a', 'testnet'), 400, 'invalid address → 400', 'treasuryAddress must be a valid Algorand address')
  await rejects(() => repo.setCampusTreasury(south.id, { treasuryAddress: A1.slice(0, 10) + (A1[10] === 'A' ? 'B' : 'A') + A1.slice(11) }, 'a', 'testnet'), 400, 'address with a bad checksum → 400')
  await rejects(() => repo.setCampusTreasury(south.id, { treasuryAddress: '' }, 'a', 'testnet'), 400, 'empty address → 400', 'treasuryAddress is required')
  await rejects(() => repo.setCampusTreasury(south.id, { treasuryAddress: 42 }, 'a', 'testnet'), 400, 'non-string address → 400')
  await rejects(() => repo.setCampusTreasury(south.id, { treasuryAddress: A1, extra: 1 }, 'a', 'testnet'), 400, 'unknown field → 400')
  await rejects(() => repo.setCampusTreasury(999999, { treasuryAddress: A1 }, 'a', 'testnet'), 404, 'missing campus → 404')
  ok((await repo.getCampus(south.id)).treasuryAddress === null && (await repo.listCampusTreasuryHistory(south.id)).length === 0, 'refused sets store nothing and write no audit row')
  await rejects(() => repo.updateCampus(south.id, { treasuryAddress: A1 }), 400, 'PATCH campus cannot set the Treasury (only the Treasury route can)')

  const west = await repo.createCampus({ name: 'West Campus', code: 'WST' })
  await repo.archiveCampus(west.id)
  await rejects(() => repo.setCampusTreasury(west.id, { treasuryAddress: A1 }, 'a', 'testnet'), 409, 'archived campus → 409')
  ok(!('deleteCampus' in repo) && !('clearCampusTreasury' in repo) && !('deleteCampusTreasuryHistory' in repo), 'no delete methods for campuses or the Treasury history')

  // --- University admin scope ---------------------------------------------------------------
  const advisor = withCampusScope(repo, session('advisor@example.edu', false, ['NTH']))
  await rejects(() => advisor.setCampusTreasury(north.id, { treasuryAddress: A1 }, 'advisor@example.edu', 'testnet'), 403, 'university admin cannot set the Treasury on their own campus → 403', CAMPUS_TREASURY_SUPER_ADMIN_ONLY)
  await rejects(() => advisor.setCampusTreasury(south.id, { treasuryAddress: A1 }, 'advisor@example.edu', 'testnet'), 403, 'university admin cannot set the Treasury on another campus → 403')
  ok((await advisor.getCampus(north.id)).treasuryAddress === A2, 'university admin can read the Treasury address of their campus')
  ok((await advisor.listCampusTreasuryHistory(north.id)).length === 2, 'university admin can read the Treasury history of their campus')
  await rejects(() => advisor.listCampusTreasuryHistory(south.id), 403, 'university admin cannot read another campus history → 403')
  ok((await repo.getCampus(north.id)).treasuryAddress === A2, 'refused university-admin writes changed nothing')
  const superScoped = withCampusScope(repo, session('admin@example.edu', true))
  const viaSuper = await superScoped.setCampusTreasury(south.id, { treasuryAddress: A1 }, 'admin@example.edu', 'testnet')
  ok(viaSuper.campus.treasuryAddress === A1 && viaSuper.change?.newAddress === A1, 'super admin passes the campus scope and can set any campus')

  // --- Resolution order: campus row > CAMPUS_TREASURY_ADDRESSES > NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS ---
  const plain = await repo.createCampus({ name: 'East Campus', code: 'EST' })
  const nth = await repo.getCampus(north.id)
  setEnv(`NTH:${ENV_MAP},EST:${ENV_MAP}`, ENV_DEFAULT)
  ok(treasuryAddressForCampus(nth) === A2 && resolveCampusTreasury(nth)?.source === 'campus', 'stored address wins over both env values')
  ok(treasuryAddressForCampus(plain) === ENV_MAP && resolveCampusTreasury(plain)?.source === 'env-map', 'no stored address → CAMPUS_TREASURY_ADDRESSES (by code)')
  setEnv(`${plain.id}:${ENV_MAP}`, ENV_DEFAULT)
  ok(treasuryAddressForCampus(plain) === ENV_MAP, 'CAMPUS_TREASURY_ADDRESSES also matches by campus id')
  setEnv(undefined, ENV_DEFAULT)
  ok(treasuryAddressForCampus(plain) === ENV_DEFAULT && resolveCampusTreasury(plain)?.source === 'env-default', 'no stored address and no map entry → NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS')
  ok(treasuryAddressForCampus(nth) === A2, 'stored address still wins over NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS')
  setEnv('EST:not-valid', ENV_DEFAULT)
  ok(treasuryAddressForCampus(plain) === null, 'a matching map entry with an invalid address resolves to null (unchanged behavior)')
  setEnv(undefined, ENV_DEFAULT)
  ok(treasuryAddressForCampus({ ...plain, treasuryAddress: 'garbage' }) === ENV_DEFAULT, 'an invalid stored value is ignored; the env fallbacks apply')
  ok(treasuryAddressForCampus({ id: plain.id, code: plain.code }) === ENV_DEFAULT, 'callers without the stored column still resolve from env')
  setEnv()
  ok(treasuryAddressForCampus(plain) === null && describeCampusTreasury(plain).message === TREASURY_NOT_CONFIGURED_MESSAGE, 'nothing set anywhere → not configured message')

  // --- Migration: an existing database gains the column and table; rows are kept ------------
  if (t.raw) {
    const Database = (await import('better-sqlite3')).default
    const old = new Database(join(work, 'v6.db'))
    ensureAcademicSchema(old)
    old.exec('DROP TABLE campus_treasury_history')
    old.exec('ALTER TABLE campuses DROP COLUMN treasuryAddress')
    old.exec(`INSERT INTO campuses (name, code, createdAt, updatedAt) VALUES ('Old', 'OLD', 'now', 'now')`)
    old.pragma('user_version = 6')
    ensureAcademicSchema(old)
    const cols = (old.prepare('PRAGMA table_info(campuses)').all() as Array<{ name: string }>).map((c) => c.name)
    const tables = (old.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name)
    const row = old.prepare('SELECT * FROM campuses WHERE code = ?').get('OLD') as { treasuryAddress: string | null; name: string }
    ok(Number(old.pragma('user_version', { simple: true })) === 9 && cols.includes('treasuryAddress') && tables.includes('campus_treasury_history'), 'SQLite migration: user_version 6 → 9 adds treasuryAddress, campus_treasury_history and treasury_auth_sessions')
    ok(row.name === 'Old' && row.treasuryAddress === null, 'SQLite migration: existing campus kept, address NULL (env fallbacks still apply)')
    ensureAcademicSchema(old)
    ok(Number(old.pragma('user_version', { simple: true })) === 9, 'SQLite migration is idempotent')
    // Fail loud: a migration error throws and leaves user_version where it was.
    const broken = new Database(join(work, 'broken.db'))
    ensureAcademicSchema(broken)
    broken.exec('DROP TABLE campus_treasury_history')
    broken.exec('ALTER TABLE campuses DROP COLUMN treasuryAddress')
    broken.exec('CREATE VIEW campus_treasury_history AS SELECT 1 AS x')
    broken.pragma('user_version = 6')
    let err: unknown = null
    try {
      ensureAcademicSchema(broken)
    } catch (e) {
      err = e
    }
    const brokenCols = (broken.prepare('PRAGMA table_info(campuses)').all() as Array<{ name: string }>).map((c) => c.name)
    ok(!!err && Number(broken.pragma('user_version', { simple: true })) === 6 && !brokenCols.includes('treasuryAddress'), 'SQLite migration error is loud: it throws, user_version stays 6 and the column is rolled back', String(err))
    broken.close()
    old.close()
  } else {
    const L = t.db as PgSqlDb
    await L.run('DROP TABLE campus_treasury_history')
    await L.run('ALTER TABLE campuses DROP COLUMN treasuryAddress')
    await L.run('UPDATE schema_version SET version = 8 WHERE id = 1')
    ok((await readPostgresSchemaVersion(L)) === 8, 'Postgres migration fixture starts at schema_version 8')
    await ensurePostgresSchema(L)
    ok((await readPostgresSchemaVersion(L)) === 11 && (await t.columns('campuses')).includes('treasuryAddress') && (await t.tables()).includes('campus_treasury_history'), 'Postgres migration: version 8 → 11 adds treasuryAddress, campus_treasury_history and treasury_auth_sessions')
    const kept = await repo.getCampus(north.id)
    ok(kept.name === 'North Campus' && kept.treasuryAddress === null, 'Postgres migration: existing campus kept, address NULL (env fallbacks still apply)')
    await ensurePostgresSchema(L)
    ok((await readPostgresSchemaVersion(L)) === 11, 'Postgres migration is idempotent')
    // Fail loud: a migration error rolls back and leaves the version at 8.
    await L.run('DROP TABLE campus_treasury_history')
    await L.run('ALTER TABLE campuses DROP COLUMN treasuryAddress')
    await L.run('CREATE VIEW campus_treasury_history AS SELECT 1 AS x')
    await L.run('UPDATE schema_version SET version = 8 WHERE id = 1')
    let err: unknown = null
    try {
      await ensurePostgresSchema(L)
    } catch (e) {
      err = e
    }
    ok(!!err && (await readPostgresSchemaVersion(L)) === 8 && !(await t.columns('campuses')).includes('treasuryAddress'), 'Postgres migration error is loud: it throws, version stays 8 and the column is rolled back', String(err))
  }
  await t.close()

  // --- Route authorization (SQLite app store, in process) -------------------------------------
  if (t.backend === 'sqlite') await routeChecks()
  else console.log('(route checks run on the SQLite backend; the scope checks above cover both stores)')
}

async function routeChecks() {
  const secret = randomBytes(24).toString('hex')
  const saved: Record<string, string | undefined> = {}
  const env: Record<string, string | undefined> = {
    SQLITE_DB_PATH: join(work, 'routes.db'),
    DATABASE_URL: undefined,
    AUTH_SESSION_SECRET: secret,
    ADMIN_EMAIL_ALLOWLIST: 'admin@example.edu,advisor@example.edu',
    SUPER_ADMIN_EMAIL_ALLOWLIST: 'admin@example.edu',
    ADMIN_CAMPUS_SCOPES: 'advisor@example.edu:NTH',
    ALGORAND_NETWORK: 'testnet',
    NEXT_PUBLIC_NETWORK: undefined,
    NEXT_PUBLIC_ALGORAND_NETWORK: undefined,
  }
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    const sign = (email: string) => {
      const now = Math.floor(Date.now() / 1000)
      const payload = Buffer.from(
        JSON.stringify({ sub: email, email, name: email, role: 'university_admin', isSuperAdmin: false, provider: 'google', iat: now, exp: now + 300 })
      ).toString('base64url')
      return `${payload}.${createHmac('sha256', secret).update(`mc-admin-session-v1.${payload}`).digest('base64url')}`
    }
    const SUPER = sign('admin@example.edu')
    const ADVISOR = sign('advisor@example.edu')
    const { GET, PUT, DELETE } = await import('../../app/api/admin/campuses/[id]/treasury/route')
    const { POST: createCampus } = await import('../../app/api/admin/campuses/route')
    type Handler = (r: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
    const call = async (handler: Handler | ((r: NextRequest) => Promise<Response>), method: string, id: number | null, token: string | null, body?: unknown) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (token) headers['x-metacampus-admin-token'] = token
      const url = id === null ? 'http://localhost/api/admin/campuses' : `http://localhost/api/admin/campuses/${id}/treasury`
      const req = new NextRequest(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      const res = await (handler as Handler)(req, { params: Promise.resolve({ id: String(id) }) })
      return { status: res.status, body: (await res.json().catch(() => null)) as any }
    }
    const created = await call(createCampus as any, 'POST', null, SUPER, { name: 'North Campus', code: 'NTH' })
    const other = await call(createCampus as any, 'POST', null, SUPER, { name: 'South Campus', code: 'STH' })
    ok(created.status === 201 && other.status === 201, 'route: super admin creates two campuses', `${created.status} ${other.status}`)
    const id = created.body.data.id as number
    const otherId = other.body.data.id as number

    let r = await call(GET as Handler, 'GET', id, null)
    ok(r.status === 401, 'route: GET Treasury without a session → 401', String(r.status))
    r = await call(PUT as Handler, 'PUT', id, null, { treasuryAddress: A1 })
    ok(r.status === 401, 'route: PUT Treasury without a session → 401', String(r.status))
    r = await call(PUT as Handler, 'PUT', id, sign('stranger@example.edu'), { treasuryAddress: A1 })
    ok(r.status === 401, 'route: PUT Treasury from an email not on the allowlists → 401', String(r.status))

    r = await call(GET as Handler, 'GET', id, SUPER)
    ok(r.status === 200 && r.body.data.address === null && r.body.data.message === TREASURY_NOT_CONFIGURED_MESSAGE && r.body.data.canEdit === true, 'route: super admin GET shows not configured and canEdit', JSON.stringify(r.body?.data ?? r.body))

    r = await call(PUT as Handler, 'PUT', id, ADVISOR, { treasuryAddress: A1 })
    ok(r.status === 403 && r.body.error === CAMPUS_TREASURY_SUPER_ADMIN_ONLY, 'route: university admin PUT on their own campus → 403', String(r.status))
    r = await call(PUT as Handler, 'PUT', otherId, ADVISOR, { treasuryAddress: A1 })
    ok(r.status === 403, 'route: university admin PUT on another campus → 403', String(r.status))

    r = await call(PUT as Handler, 'PUT', id, SUPER, { treasuryAddress: 'nope' })
    ok(r.status === 400, 'route: super admin PUT with an invalid address → 400', String(r.status))
    r = await call(PUT as Handler, 'PUT', id, SUPER, { treasuryAddress: A1 })
    ok(r.status === 200 && r.body.data.campus.treasuryAddress === A1 && r.body.data.change.changedBy === 'admin@example.edu' && r.body.data.treasury.source === 'campus', 'route: super admin PUT sets the address and records the actor', String(r.status))

    r = await call(GET as Handler, 'GET', id, ADVISOR)
    ok(r.status === 200 && r.body.data.address === A1 && r.body.data.source === 'campus' && r.body.data.canEdit === false && r.body.data.history.length === 1, 'route: university admin GET on their campus → 200, read-only (canEdit false)', String(r.status))
    r = await call(GET as Handler, 'GET', otherId, ADVISOR)
    ok(r.status === 403, 'route: university admin GET on another campus → 403', String(r.status))

    r = await call(DELETE as any, 'DELETE', id, SUPER)
    ok(r.status === 405, 'route: DELETE Treasury → 405 (deleting is not permitted)', String(r.status))
    r = await call(DELETE as any, 'DELETE', id, null)
    ok(r.status === 401, 'route: DELETE Treasury without a session → 401', String(r.status))

    // Read-only demo: the Treasury address stays readable but cannot be set (route guard + middleware rule).
    ok(isBlockedInReadOnly('/api/admin/campuses/' + id + '/treasury', 'PUT') && isBlockedInReadOnly('/api/admin/campuses/' + id + '/treasury/', 'PATCH'), 'demo mode: middleware blocks PUT and PATCH on /api/admin/campuses/:id/treasury')
    ok(!isBlockedInReadOnly('/api/admin/campuses/' + id + '/treasury', 'GET') && !isBlockedInReadOnly('/api/admin/campuses/' + id, 'PATCH') && !isBlockedInReadOnly('/api/admin/campuses', 'POST'), 'demo mode: Treasury GET and the rest of the campus catalog stay open')
    ok(!isBlockedInReadOnly('/api/auth/treasury/challenge', 'POST') && !isBlockedInReadOnly('/api/auth/treasury/callback', 'POST') && isBlockedInReadOnly('/api/badge-requests/approve', 'POST') && isBlockedInReadOnly('/api/badge-requests/1/sealed', 'POST'), 'demo mode: Treasury sign-in stays open; Approve and Record seal stay blocked')
    process.env.DEMO_READ_ONLY = 'true'
    try {
      r = await call(PUT as Handler, 'PUT', id, SUPER, { treasuryAddress: A2 })
      ok(r.status === 503 && r.body.readOnly === true, 'route: PUT in the read-only demo → 503 readOnly (route guard)', String(r.status))
      r = await call(PUT as Handler, 'PATCH', id, SUPER, { treasuryAddress: A2 })
      ok(r.status === 503 && r.body.readOnly === true, 'route: PATCH in the read-only demo → 503 readOnly (route guard)', String(r.status))
      r = await call(GET as Handler, 'GET', id, SUPER)
      ok(r.status === 200 && r.body.data.address === A1 && r.body.data.canEdit === false && r.body.data.readOnly === true && r.body.data.history.length === 1, 'route: GET in the read-only demo → 200, canEdit false, readOnly true, no audit row added', String(r.status))
    } finally {
      delete process.env.DEMO_READ_ONLY
    }

    r = await call(PUT as Handler, 'PUT', id, SUPER, { treasuryAddress: algosdk.encodeAddress(new Uint8Array(32)) })
    ok(r.status === 400 && /all-zero/.test(r.body.error ?? ''), 'route: PUT the all-zero address → 400', String(r.status))

    process.env.ALGORAND_NETWORK = 'mainnet'
    r = await call(PUT as Handler, 'PUT', id, SUPER, { treasuryAddress: A2 })
    ok(r.status === 409 && /MainNet is not supported in this release/.test(r.body.error ?? ''), 'route: PUT on MainNet → 409 (MainNet blocked message)', String(r.status))
    process.env.ALGORAND_NETWORK = 'testnet'
    r = await call(GET as Handler, 'GET', id, SUPER)
    ok(r.body.data.address === A1 && r.body.data.history.length === 1, 'route: the MainNet refusal stored nothing')
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    for (const k of TREASURY_ENV) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(work, { recursive: true, force: true })
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  })
