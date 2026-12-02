/**
 * Concurrency regression: many concurrent same-email university sign-ups must produce
 * exactly one pending row and exactly one notification (mock) per round; every loser
 * gets the existing 409 with existingRequestId and sends no email.
 *
 *   node --import tsx scripts/admin/check-signup-concurrency.ts                  # SQLite
 *   TEST_DB=pglite node --import tsx scripts/admin/check-signup-concurrency.ts   # embedded Postgres
 *   PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres \
 *     node --import tsx scripts/admin/check-signup-concurrency.ts               # real local Postgres
 *   BASE_URL=http://127.0.0.1:PORT node --import tsx scripts/admin/check-signup-concurrency.ts
 *
 * PG_TEST_URL must point at localhost; the check creates (and drops) its own throwaway
 * database there. It never reads DATABASE_URL. Default layer is the repository (create
 * then mock-notify, matching the route: the insert commits before any email). With
 * BASE_URL, the same rounds run over HTTP against a running server (CAPTCHA token qa-ok
 * unless TURNSTILE_TOKEN is set). The server must honor x-real-ip (TRUST_PROXY_HEADERS=true
 * or VERCEL=1); otherwise the global /api rate limit shares one bucket. ROUNDS (default 50), 5 concurrent attempts per round.
 * Nothing is signed; no real email is sent at the repo layer.
 */
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UniversityRecordsRepo, PendingSignupExistsError } from '../../lib/university-records'
import { createPgSqlDb } from '../../lib/storage/postgres'
import { ensurePostgresSchema } from '../../lib/storage/postgres-schema'
import type { SqlDb } from '../../lib/storage/sql-db'
import { backendLabel, openTestDb } from './test-db'

const require = createRequire(import.meta.url)
const ROUNDS = Number(process.env.ROUNDS || 50)
const CONC = Number(process.env.CONC || 5)
const PG_URL = process.env.PG_TEST_URL || ''
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '')

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

async function openRepo(): Promise<{ label: string; db: SqlDb; close: () => Promise<void> }> {
  if (PG_URL) {
    const u = new URL(PG_URL)
    if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) throw new Error('PG_TEST_URL must point at localhost')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { Pool } = require('pg') as { Pool: new (cfg: { connectionString: string; max?: number }) => any }
    const name = `mc_signup_${process.pid}_${Date.now()}`
    const admin = new Pool({ connectionString: PG_URL })
    await admin.query(`CREATE DATABASE ${name}`)
    await admin.end()
    u.pathname = `/${name}`
    const pool = new Pool({ connectionString: u.toString(), max: 12 })
    const db = createPgSqlDb(pool as never)
    await ensurePostgresSchema(db)
    return {
      label: `Postgres ${(await pool.query('SHOW server_version')).rows[0].server_version} (localhost, real server)`,
      db,
      close: async () => {
        await pool.end()
        const a = new Pool({ connectionString: PG_URL })
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
        await a.end()
      },
    }
  }
  const t = await openTestDb(mkdtempSync(join(tmpdir(), 'mc-signup-conc-')))
  return { label: backendLabel(), db: t.db, close: () => t.close() }
}

const payload = (email: string) => ({
  walletAddress: null,
  institutionName: 'Race University',
  contactName: 'Alex Demo',
  contactTitle: 'Registrar',
  contactEmail: email,
  contactPhone: '555-0100',
  institutionWebsite: 'https://race.example.edu',
  verificationDocuments: undefined,
})

async function runRepo() {
  const { label, db, close } = await openRepo()
  const repo = new UniversityRecordsRepo(db)
  console.log(`backend: ${label}`)
  let bad = 0
  let checkedLosers = 0
  for (let r = 0; r < ROUNDS; r++) {
    const email = `race${r}.conc@example.edu`
    let emails = 0
    const settled = await Promise.all(
      Array.from({ length: CONC }, async () => {
        try {
          const id = await repo.createSignupRequest(payload(email))
          emails++
          return { status: 200 as const, id, existingRequestId: undefined as number | undefined }
        } catch (e) {
          if (e instanceof PendingSignupExistsError) {
            return { status: 409 as const, id: undefined, existingRequestId: e.existingRequestId }
          }
          throw e
        }
      })
    )
    const pending = (await repo.getSignupsByEmail(email)).filter((s) => s.status === 'pending')
    const wins = settled.filter((s) => s.status === 200)
    const losses = settled.filter((s) => s.status === 409)
    const winnerId = wins[0]?.id ?? pending[0]?.id
    const losersOk =
      losses.length === CONC - 1 &&
      losses.every((s) => s.existingRequestId === winnerId && s.existingRequestId != null)
    const good = wins.length === 1 && pending.length === 1 && emails === 1 && pending[0]?.id === winnerId && losersOk
    if (!good) bad++
    checkedLosers += losses.length
  }
  ok(bad === 0, `repo: 0 bad rounds out of ${ROUNDS} (${checkedLosers} losers checked) on ${label}`)
  ok(true, `repo: ${ROUNDS} rounds of ${CONC} concurrent same-email sign-ups; exactly 1 pending row and 1 email (mock) per round, losers get 409 with existingRequestId`)
  await close()
}

async function runHttp() {
  console.log(`backend: HTTP ${BASE_URL}`)
  const token = process.env.TURNSTILE_TOKEN || 'qa-ok'
  let bad = 0
  let checkedLosers = 0
  for (let r = 0; r < ROUNDS; r++) {
    const email = `race${r}.http@example.edu`
    const settled = await Promise.all(
      Array.from({ length: CONC }, async (_, i) => {
        const res = await fetch(`${BASE_URL}/api/university-signup`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-real-ip': `192.0.2.${(10 + (r * CONC + i) % 200)}`,
            origin: BASE_URL,
          },
          body: JSON.stringify({
            institutionName: 'Race University',
            contactName: 'Alex Demo',
            contactTitle: 'Registrar',
            contactEmail: email,
            institutionWebsite: 'https://race.example.edu',
            turnstileToken: token,
          }),
        })
        const body = (await res.json()) as { error?: string; existingRequestId?: number | string; requestId?: string; success?: boolean }
        return {
          status: res.status,
          error: body.error || '',
          existingRequestId: body.existingRequestId != null ? Number(body.existingRequestId) : undefined,
          requestId: body.requestId != null ? Number(body.requestId) : undefined,
        }
      })
    )
    const wins = settled.filter((s) => s.status === 200)
    const losses = settled.filter((s) => s.status === 409)
    const winnerId = wins[0]?.requestId
    const losersOk =
      losses.length === CONC - 1 &&
      losses.every(
        (s) =>
          s.error === 'A pending signup request already exists for this .edu email address' &&
          Number(s.existingRequestId) === Number(winnerId)
      )
    const good = wins.length === 1 && losersOk
    if (!good) bad++
    checkedLosers += losses.length
  }
  ok(bad === 0, `http: 0 bad rounds out of ${ROUNDS} (${checkedLosers} losers checked) against ${BASE_URL}`)
  ok(true, `http: ${ROUNDS} rounds of ${CONC} concurrent same-email sign-ups; exactly 1 success per round, losers get 409 with existingRequestId`)
}

async function main() {
  if (BASE_URL) await runHttp()
  else await runRepo()
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
