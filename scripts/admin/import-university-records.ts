/**
 * One-off, idempotent copy of university sign-ups and transcripts from a SQLite file into Postgres.
 *
 *   DATABASE_URL=<postgres url> SQLITE_DB_PATH=<file> \
 *     node --import tsx scripts/admin/import-university-records.ts [--dry-run]
 *
 * Reads both settings from the environment at run time and never prints them. The SQLite file is
 * opened read-only. Ids are kept (request ids appear in emails); identical existing rows are
 * skipped; a same-id row whose contents differ is a conflict (field names only, never overwritten).
 * Every write has its own savepoint. Safe to run more than once.
 *
 * --dry-run makes no writes, including no schema setup. Missing tables are reported as would-create.
 * Pending-email duplicate sets (source, and target if already readable) are printed as row ids only.
 * Exit code is non-zero on failures, conflicts, or pending-email duplicates.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Pool } from '@neondatabase/serverless'
import { defaultSqlitePath } from '../../lib/sqlite-path'
import { createPgSqlDb, createPgSqlDbWithoutSchema, databaseUrlFromEnv, neonPoolConfig } from '../../lib/storage/postgres'
import { ensurePostgresSchema } from '../../lib/storage/postgres-schema'
import { formatPendingEmailDuplicateSets, importUniversityRecords } from '../../lib/university-records'
import type { UniversityImportResult } from '../../lib/university-records'

const require = createRequire(import.meta.url)

function printResult(r: UniversityImportResult, dryRun: boolean) {
  const prefix = dryRun ? 'DRY RUN: ' : ''
  if (r.wouldCreate) {
    const missing = [
      r.wouldCreate.university_signups ? 'university_signups' : '',
      r.wouldCreate.transcripts ? 'transcripts' : '',
    ].filter(Boolean)
    if (missing.length) console.log(`${prefix}would-create: ${missing.join(', ')}`)
  }
  console.log(`${prefix}sign-ups: ${JSON.stringify(r.signups)}`)
  console.log(`${prefix}transcripts: ${JSON.stringify(r.transcripts)}`)
  if (r.pendingEmailDuplicates.source.length) {
    console.log(`${prefix}pending-email duplicate set(s) in the source: ids ${formatPendingEmailDuplicateSets(r.pendingEmailDuplicates.source)}`)
  }
  if (r.pendingEmailDuplicates.target && r.pendingEmailDuplicates.target.length) {
    console.log(`${prefix}pending-email duplicate set(s) in the target: ids ${formatPendingEmailDuplicateSets(r.pendingEmailDuplicates.target)}`)
  }
  for (const c of r.conflicts) console.log(`${dryRun ? 'DRY RUN: ' : ''}conflict: ${c}`)
  for (const f of r.failures) console.log(`failed: ${f}`)
}

function hasProblems(r: UniversityImportResult): boolean {
  return !!(
    r.signups.failed ||
    r.transcripts.failed ||
    r.signups.conflicts ||
    r.transcripts.conflicts ||
    r.conflicts.length ||
    r.pendingEmailDuplicates.source.length ||
    (r.pendingEmailDuplicates.target && r.pendingEmailDuplicates.target.length)
  )
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const url = databaseUrlFromEnv()
  if (!url) {
    console.error('DATABASE_URL is not set: nothing to import into.')
    process.exit(2)
  }
  const file = defaultSqlitePath()
  if (!existsSync(file)) {
    console.log('No SQLite file at the configured path (SQLITE_DB_PATH or the default); nothing to import.')
    return
  }
  if (typeof globalThis.WebSocket === 'undefined') {
    console.error('DATABASE_URL needs Node 24 (global WebSocket) for the Neon adapter')
    process.exit(2)
  }
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  const source = new Database(file, { readonly: true, fileMustExist: true })
  const pool = new Pool(neonPoolConfig(url))
  try {
    // Never auto-migrate on this connection: --dry-run must not create tables, and the
    // pre-flight duplicate check must see the target as it is.
    const probe = createPgSqlDbWithoutSchema(pool as never)
    const preview = await importUniversityRecords(probe, source, { dryRun: true })
    if (dryRun) {
      printResult(preview, true)
      if (hasProblems(preview)) process.exitCode = 1
      return
    }
    if (hasProblems(preview) && (preview.pendingEmailDuplicates.source.length || (preview.pendingEmailDuplicates.target && preview.pendingEmailDuplicates.target.length))) {
      printResult(preview, true)
      console.error('Refusing to import while pending-email duplicate sets exist (ids only above). No rows were written and the schema was not changed.')
      process.exitCode = 1
      return
    }
    const target = createPgSqlDb(pool as never)
    await ensurePostgresSchema(target)
    const r = await importUniversityRecords(target, source)
    printResult(r, false)
    if (hasProblems(r)) process.exitCode = 1
  } finally {
    source.close()
    await pool.end()
  }
}
main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(e instanceof Error ? e.message : 'import failed')
    process.exit(1)
  }
)
