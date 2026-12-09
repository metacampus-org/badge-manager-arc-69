/**
 * Concurrency regression check: many concurrent approves of the SAME off-chain request must
 * give exactly one success, one issuance and one claim on the request row; every loser must
 * get the plain "Already approved" 409 carrying the winner's issuanceId and status.
 * Second check: concurrent approves of DIFFERENT requests for the SAME student wallet must all
 * succeed, with exactly one plain transfer and every other group on the clawback path (the
 * Postgres wallet advisory lock makes them pick their paths one at a time).
 * Third check: concurrent approves of DIFFERENT requests for a FRESH wallet (no issuance yet):
 * all succeed and exactly one is a plain transfer; the rest use the clawback path.
 *
 *   node --import tsx scripts/admin/check-approve-concurrency.ts                  # SQLite
 *   TEST_DB=pglite node --import tsx scripts/admin/check-approve-concurrency.ts   # embedded Postgres
 *   PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres \
 *     node --import tsx scripts/admin/check-approve-concurrency.ts                # real local Postgres
 *
 * PG_TEST_URL must point at localhost; the check creates (and drops) its own throwaway database
 * there. It never reads DATABASE_URL. LAYER=repo (BadgeIssuanceRepo.approve) or LAYER=api
 * (approveBadgeRequest with stub algod and mC Token holdings deps); default runs both. ROUNDS (default 100),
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
import { BadgeRequestRepo } from '../../lib/badge-requests'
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
  const requests = new BadgeRequestRepo(db)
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
    const hash = 'f'.repeat(48)
    await requests.create({ campusId: camp.id, requestHash: hash, studentRowId: stu.id, walletAddress: wallet, hashVerified: false, walletVerified: true, requestedBy: null })
    const { note, json } = buildArc69Note({ institutionId: 'demo', courseCode: 'K', courseName: 'K', term: 'T', requestHash: hash, studentHash: '0x' + 'ab'.repeat(32), sessionAsa: 7, slo: [] })
    const deps = {
      catalog: cat, students, issuances: iss, requests,
      issuerForCampus: () => issuer, network: 'testnet', fetchParams: async () => TESTNET,
      readHoldings: async () => ({
        freeze: issuer, clawback: issuer, decimals: 0,
        student: { optedIn: true, amount: BigInt(0), frozen: false },
        treasury: { optedIn: true, amount: BigInt(100), frozen: false },
      }),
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
    if (active.length !== 1) problems.push(`${active.length} active issuances`)
    const claimed = await requests.findByHash(camp.id, hash)
    if (claimed?.issuanceId !== winnerId) problems.push(`request claim points at ${claimed?.issuanceId}, not the winner`)
    // Same student, different requests, concurrently: all succeed; exactly one plain transfer.
    const hashes = Array.from({ length: n }, (_, k) => (k + 1).toString(16).padStart(2, '0').repeat(24))
    for (const h of hashes) await requests.create({ campusId: camp.id, requestHash: h, studentRowId: stu.id, walletAddress: wallet, hashVerified: false, walletVerified: true, requestedBy: null })
    const many = await Promise.allSettled(
      hashes.map((h) =>
        layer === 'api'
          ? approveBadgeRequest(deps, { campusId: camp.id, requestHash: h, courseId: course.id, term: 'T', sessionAsa: 7 }, null)
          : iss.approve({ campusId: camp.id, requestHash: h, studentRowId: stu.id, courseId: course.id, sessionAsa: 7, walletAddress: wallet, issuerAddress: issuer, term: 'T', hashVerified: false, note, noteJson: json, network: 'testnet' })
      )
    )
    const okMany = many.filter((m) => m.status === 'fulfilled') as PromiseFulfilledResult<{ seal: { transferPath: string } }>[]
    if (okMany.length !== n) problems.push(`${n - okMany.length} of ${n} same-wallet approves failed`)
    // The first request above already holds a plain transfer, so every one of these must be clawback.
    const plain = okMany.filter((m) => m.value.seal.transferPath === 'axfer').length
    if (plain !== 0) problems.push(`${plain} extra plain transfers for one wallet`)
    // Fresh wallet (no issuance yet): concurrent approves of different requests for that wallet.
    // Exactly one must be a plain transfer (the first badge); every other one a clawback transfer.
    const freshWallet = algosdk.encodeAddress(new Uint8Array(32).fill(160 + r))
    const fresh = await students.createStudent({ campusId: camp.id, studentId: 'S2', studentHash: '0x' + 'cd'.repeat(32), walletAddress: freshWallet })
    const freshHashes = Array.from({ length: n }, (_, k) => (0xa0 + k).toString(16).repeat(24))
    for (const h of freshHashes) await requests.create({ campusId: camp.id, requestHash: h, studentRowId: fresh.id, walletAddress: freshWallet, hashVerified: false, walletVerified: true, requestedBy: null })
    const freshMany = await Promise.allSettled(
      freshHashes.map((h) =>
        layer === 'api'
          ? approveBadgeRequest(deps, { campusId: camp.id, requestHash: h, courseId: course.id, term: 'T', sessionAsa: 7 }, null)
          : iss.approve({ campusId: camp.id, requestHash: h, studentRowId: fresh.id, courseId: course.id, sessionAsa: 7, walletAddress: freshWallet, issuerAddress: issuer, term: 'T', hashVerified: false, note, noteJson: json, network: 'testnet' })
      )
    )
    const okFresh = freshMany.filter((m) => m.status === 'fulfilled') as PromiseFulfilledResult<{ seal: { transferPath: string } }>[]
    if (okFresh.length !== n) problems.push(`${n - okFresh.length} of ${n} fresh-wallet approves failed`)
    const freshPlain = okFresh.filter((m) => m.value.seal.transferPath === 'axfer').length
    if (freshPlain !== 1) problems.push(`${freshPlain} plain transfers for a fresh wallet (expected exactly 1)`)
    if (problems.length) {
      bad++
      if (samples.length < 3) samples.push(`round ${r} (n=${n}): ${problems.join('; ')}`)
    }
  }
  console.log(`      ${layer} on ${label}: loser answers ${JSON.stringify(Object.fromEntries(histogram))}`)
  ok(ROUNDS >= 100, `${layer}: ${ROUNDS} rounds of 5 to 10 concurrent approves of one request, then 5 to 10 of different requests for the same wallet, then 5 to 10 for a fresh wallet (exactly one plain transfer)`)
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
