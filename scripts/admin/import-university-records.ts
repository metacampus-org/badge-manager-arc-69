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
import {
  formatImportReport,
  IMPORT_REFUSED_PENDING_EMAIL_DUPLICATES,
  importUniversityRecords,
  type UniversityImportResult,
} from '../../lib/university-records'


const require = createRequire(import.meta.url)

function printResult(r: UniversityImportResult, kind: 'dry-run' | 'refused' | 'real') {
  const opts = kind === 'dry-run' ? { dryRun: true } : kind === 'refused' ? { refused: true } : {}
  for (const line of formatImportReport(r, opts)) console.log(line)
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
      printResult(preview, 'dry-run')
      if (hasProblems(preview)) process.exitCode = 1
      return
    }
    if (hasProblems(preview) && (preview.pendingEmailDuplicates.source.length || (preview.pendingEmailDuplicates.target && preview.pendingEmailDuplicates.target.length))) {
      // Real import: the preview is not a dry run, so it must not be labelled "DRY RUN: ".
      printResult(preview, 'refused')
      console.error(IMPORT_REFUSED_PENDING_EMAIL_DUPLICATES)
      process.exitCode = 1
      return
    }
    const target = createPgSqlDb(pool as never)
    await ensurePostgresSchema(target)
    const r = await importUniversityRecords(target, source)
    printResult(r, 'real')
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
