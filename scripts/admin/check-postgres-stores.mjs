#!/usr/bin/env node
/**
 * Postgres test path: run the SAME store checks as SQLite against an embedded
 * in-process Postgres (@electric-sql/pglite, in memory), plus the Postgres-only
 * adapter checks. No remote database, no DATABASE_URL, no network.
 *
 *   node scripts/admin/check-postgres-stores.mjs
 */
import { spawnSync } from 'node:child_process'

const checks = [
  'scripts/admin/check-catalog-store.ts',
  'scripts/admin/check-students.ts',
  'scripts/admin/check-badge-issuance.ts',
  'scripts/admin/check-university-records.ts',
  'scripts/admin/check-signup-concurrency.ts',
  'scripts/admin/check-postgres-adapter.ts',
  'scripts/admin/check-campus-treasury.ts',
  'scripts/admin/check-treasury-auth.ts',
]

const env = { ...process.env, TEST_DB: 'pglite' }
// Never let a developer's real DATABASE_URL leak into the test run.
delete env.DATABASE_URL

let failed = 0
for (const file of checks) {
  console.log(`\n=== ${file} (TEST_DB=pglite)`)
  const r = spawnSync(process.execPath, ['--import', 'tsx', file], { stdio: 'inherit', env })
  if (r.status !== 0) {
    failed++
    console.log(`*** ${file} FAILED (exit ${r.status})`)
  }
}
console.log(failed ? `\n${failed} Postgres check file(s) FAILED` : '\nAll Postgres (PGlite) checks passed')
process.exit(failed ? 1 : 0)
