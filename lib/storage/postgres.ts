/**
 * Postgres (Neon) connection for the stores, used when DATABASE_URL is set.
 *
 * Driver: @neondatabase/serverless `Pool` (node-postgres compatible, over WebSockets).
 * Node 24 (package engines 24.x, and Vercel's Node 24 runtime) provides a global WebSocket; on older Node, the
 * pool cannot connect and the first query fails with a clear error.
 *
 * Nothing connects at import or construction time: the pool opens a connection on the
 * first query, and the schema (lib/storage/postgres-schema.ts) is created lazily once.
 * The connection string only ever comes from the DATABASE_URL environment variable.
 */
import { Pool } from '@neondatabase/serverless'
import { PgSqlDb, type PgPoolLike } from './sql-db'
import { ensurePostgresSchema } from './postgres-schema'

/** Wrap any node-postgres-compatible pool (Neon Pool, or PGlite in tests) as a SqlDb with lazy schema setup. */
export function createPgSqlDb(pool: PgPoolLike): PgSqlDb {
  return new PgSqlDb(pool, ensurePostgresSchema)
}

/** Same pool wrapper, but never runs ensurePostgresSchema. Used by importer --dry-run so a missing schema is reported as would-create, not created. */
export function createPgSqlDbWithoutSchema(pool: PgPoolLike): PgSqlDb {
  return new PgSqlDb(pool)
}

/**
 * Fail fast when the Postgres host does not answer: the connect attempt gives up after
 * this many ms and the route returns its existing generic 500 (no request hangs).
 */
export const NEON_CONNECTION_TIMEOUT_MS = 5000

/** Pool options for a connection string (exported so tests can check them without connecting). */
export function neonPoolConfig(databaseUrl: string): { connectionString: string; connectionTimeoutMillis: number } {
  return { connectionString: databaseUrl, connectionTimeoutMillis: NEON_CONNECTION_TIMEOUT_MS }
}

/** Open a Neon pool for a connection string. Does not connect until the first query. */
export function createNeonSqlDb(databaseUrl: string): PgSqlDb {
  if (typeof globalThis.WebSocket === 'undefined') {
    throw new Error('Postgres (DATABASE_URL) needs Node 24 (package engines 24.x; global WebSocket) for @neondatabase/serverless')
  }
  const pool = new Pool(neonPoolConfig(databaseUrl))
  return createPgSqlDb(pool as unknown as PgPoolLike)
}

let shared: { url: string; db: PgSqlDb } | null = null

/** App singleton: one pool per DATABASE_URL, shared by every store. */
export function getPostgresSqlDb(databaseUrl: string): PgSqlDb {
  if (!shared || shared.url !== databaseUrl) {
    shared = { url: databaseUrl, db: createNeonSqlDb(databaseUrl) }
  }
  return shared.db
}

/** Test-only: forget the shared pool (does not connect or close anything remote). */
export function resetPostgresSqlDbForTests(): void {
  shared = null
}

/** Trimmed DATABASE_URL, or null when unset/blank. */
export function databaseUrlFromEnv(): string | null {
  const url = process.env.DATABASE_URL
  return typeof url === 'string' && url.trim() ? url.trim() : null
}
