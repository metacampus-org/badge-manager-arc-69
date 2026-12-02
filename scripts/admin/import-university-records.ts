/**
 * One-off, idempotent copy of university sign-ups and transcripts from a SQLite file into Postgres.
 *
 *   DATABASE_URL=<postgres url> SQLITE_DB_PATH=<file> \
 *     node --import tsx scripts/admin/import-university-records.ts [--dry-run]
 *
 * Reads both settings from the environment at run time and never prints them. The SQLite file is
 * opened read-only. Ids are kept (request ids appear in emails); rows that already exist are
 * skipped; every row has its own savepoint, so a bad row is reported and the rest still import.
 * Safe to run more than once. Prints counts and the table/id of any failed row, no row contents.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defaultSqlitePath } from '../../lib/sqlite-path'
import { databaseUrlFromEnv, getPostgresSqlDb } from '../../lib/storage/postgres'
import { ensurePostgresSchema } from '../../lib/storage/postgres-schema'
import { importUniversityRecords } from '../../lib/university-records'

const require = createRequire(import.meta.url)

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
  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  const source = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const target = getPostgresSqlDb(url)
    await ensurePostgresSchema(target)
    const r = await importUniversityRecords(target, source, { dryRun })
    console.log(`${dryRun ? 'DRY RUN: ' : ''}sign-ups: ${JSON.stringify(r.signups)}`)
    console.log(`${dryRun ? 'DRY RUN: ' : ''}transcripts: ${JSON.stringify(r.transcripts)}`)
    for (const f of r.failures) console.log(`failed: ${f}`)
    if (r.signups.failed || r.transcripts.failed) process.exitCode = 1
  } finally {
    source.close()
  }
}
main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(e instanceof Error ? e.message : 'import failed')
    process.exit(1)
  }
)
