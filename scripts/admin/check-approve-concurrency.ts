/**
 * Concurrency regression check: many concurrent approves of the SAME request must give
 * exactly one success, one issuance and one reserved blank mC Token; every loser must get
 * the plain "Already approved" 409 carrying the winner's issuanceId and status.
 * (Postgres used to hand some losers "No blank mC Token available" via SKIP LOCKED, or an
 * "Already approved" 409 with no details after a 23505.)
 *
 *   node --import tsx scripts/admin/check-approve-concurrency.ts                  # SQLite
 *   TEST_DB=pglite node --import tsx scripts/admin/check-approve-concurrency.ts   # embedded Postgres
 *   PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres \
 *     node --import tsx scripts/admin/check-approve-concurrency.ts                # real local Postgres
 *
 * PG_TEST_URL must point at localhost; the check creates (and drops) its own throwaway database
 * there. It never reads DATABASE_URL. LAYER=repo (BadgeIssuanceRepo.approve) or LAYER=api
 * (approveBadgeRequest with stub chain and algod deps); default runs both. ROUNDS (default 100),
 * 5 to 10 concurrent approves per round. Nothing is signed or sent; no network except that
 * localhost Postgres.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import algosdk from 'algosdk'
import { AcademicError, AcademicStructureRepo } from '../../lib/academic-structure'
import { StudentRecordsRepo } from '../../lib/student-records'
import { BadgeIssuanceRepo, buildArc69Note, alreadyApprovedMessage } from '../../lib/badge-issuance'
import { BlankMcTokenRepo } from '../../lib/blank-mc-tokens'
import { approveBadgeRequest, type BadgeRequestDeps } from '../../lib/badge-request-api'
import { createPgSqlDb } from '../../lib/storage/postgres'
import { ensurePostgresSchema } from '../../lib/storage/postgres-schema'
import type { SqlDb } from '../../lib/storage/sql-db'
import { backendLabel, openTestDb } from './test-db'

const require = createRequire(import.meta.url)
const ROUNDS = Number(process.env.ROUNDS || 100)
const PG_URL = process.env.PG_TEST_URL || ''
const LAYERS = (process.env.LAYER ? [process.env.LAYER] : ['repo', 'api']) as Array<'repo' | 'api'>
const TESTNET = {
  genesisID: 'testnet-v1.0',
  genesisHash: Buffer.from('SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=', 'base64'),
  firstValid: BigInt(1), lastValid: BigInt(1000), fee: BigInt(1000), minFee: BigInt(1000), flatFee: true,
}

async function open(layer: string): Promise<{ label: string; db: SqlDb; close: () => Promise<void> }> {
  if (PG_URL) {
    const u = new URL(PG_URL)
    if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) throw new Error('PG_TEST_URL must point at localhost')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { Pool } = require('pg') as { Pool: new (cfg: { connectionString: string; max?: number }) => any }
    const name = `mc_conc_${layer}_${process.pid}_${Date.now()}`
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
  const t = await openTestDb(mkdtempSync(join(tmpdir(), 'mc-conc-')))
  return { label: backendLabel(), db: t.db, close: () => t.close() }
}

async function runLayer(layer: 'repo' | 'api') {
  const { label, db, close } = await open(layer)
  const cat = new AcademicStructureRepo(db)
  const students = new StudentRecordsRepo(db)
  const iss = new BadgeIssuanceRepo(db)
  const pool = new BlankMcTokenRepo(db)
  const issuer = algosdk.encodeAddress(new Uint8Array(32).fill(41))
  let bad = 0
  let totalLosers = 0
  const samples: string[] = []
  const histogram = new Map<string, number>()

  for (let r = 0; r < ROUNDS; r++) {
    const n = 5 + (r % 6) // 5..10 concurrent approves
    const camp = await cat.createCampus({ name: `C${r}`, code: `C${r}` })
    const dep = await cat.createDepartment({ campusId: camp.id, name: 'D', code: 'D' })
    const course = await cat.createCourse({ departmentId: dep.id, name: 'K', code: 'K' })
    const wallet = algosdk.encodeAddress(new Uint8Array(32).fill(50 + (r % 100)))
    const stu = await students.createStudent({ campusId: camp.id, studentId: 'S1', studentHash: '0x' + 'ab'.repeat(32), walletAddress: wallet })
    const tokens = 3
    for (let k = 1; k <= tokens; k++) await pool.record({ campusId: camp.id, asaId: 100000 + r * 10 + k, issuerAddress: issuer, chainVerified: true, network: 'testnet' })
    const hash = 'f'.repeat(48)
    const { note, json } = buildArc69Note({ institutionId: 'demo', courseCode: 'K', courseName: 'K', term: 'T', requestHash: hash, studentHash: '0x' + 'ab'.repeat(32), sessionAsa: 7, slo: [] })
    const deps = {
      catalog: cat, students, issuances: iss,
      readChain: async () => ({ appId: 1, requests: [{ hash, sender: wallet, requestedAt: 1, approved: false, approvedAt: null, txId: 'T', round: 1 }], notices: [] }),
      issuerForCampus: () => issuer, studentIdVerify: false, network: 'testnet', fetchParams: async () => TESTNET,
    } as unknown as BadgeRequestDeps
    const one = () =>
      layer === 'api'
        ? approveBadgeRequest(deps, { campusId: camp.id, requestHash: hash, courseId: course.id, term: 'T', sessionAsa: 7 }, null)
        : iss.approve({ campusId: camp.id, requestHash: hash, studentRowId: stu.id, courseId: course.id, sessionAsa: 7, walletAddress: wallet, issuerAddress: issuer, term: 'T', hashVerified: false, note, noteJson: json, network: 'testnet' })

    const settled = await Promise.allSettled(Array.from({ length: n }, one))
    const winners = settled.filter((s) => s.status === 'fulfilled') as PromiseFulfilledResult<{ id: number; status: string }>[]
    const losers = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[]
    totalLosers += losers.length
    const problems: string[] = []
    if (winners.length !== 1) problems.push(`${winners.length} successes`)
    const winnerId = winners[0]?.value.id
    for (const l of losers) {
      const e = l.reason
      const key = e instanceof AcademicError ? `${e.status} ${e.message.slice(0, 48)} ${e.details ? 'with details' : 'NO details'}` : `ERR ${e?.code ?? ''} ${e?.message ?? e}`
      histogram.set(key, (histogram.get(key) ?? 0) + 1)
      const good =
        e instanceof AcademicError && e.status === 409 && e.message === alreadyApprovedMessage('seal_queued') &&
        e.details?.issuanceId === winnerId && e.details?.status === 'seal_queued'
      if (!good) problems.push(`loser: ${key}`)
    }
    const active = (await iss.list(camp.id)).filter((i) => i.status !== 'released')
    const toks = await pool.list(camp.id)
    const reserved = toks.filter((t) => t.status === 'reserved')
    if (active.length !== 1) problems.push(`${active.length} active issuances`)
    if (reserved.length !== 1 || reserved[0]?.issuanceId !== winnerId) problems.push(`${reserved.length} reserved tokens`)
    if (toks.filter((t) => t.status === 'available').length !== tokens - 1) problems.push('pool count off')
    if (problems.length) {
      bad++
      if (samples.length < 3) samples.push(`round ${r} (n=${n}): ${problems.join('; ')}`)
    }
  }
  console.log(`      ${layer} on ${label}: loser answers ${JSON.stringify(Object.fromEntries(histogram))}`)
  ok(ROUNDS >= 100, `${layer}: ${ROUNDS} rounds of 5 to 10 concurrent approves of one request`)
  ok(bad === 0, `${layer}: ${bad} bad rounds out of ${ROUNDS} (${totalLosers} losers checked) on ${label}`, samples.join(' | '))
  await close()
}

let failures = 0
function ok(cond: boolean, label: string, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

async function main() {
  for (const layer of LAYERS) await runLayer(layer)
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
