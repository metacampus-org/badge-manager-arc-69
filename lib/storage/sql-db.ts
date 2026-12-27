/**
 * Minimal async SQL layer shared by the catalog, student, badge-request and badge-issuance
 * stores, with two backends:
 *
 *   - SQLite (better-sqlite3, the default, local file). Statements run synchronously
 *     under an async mutex so a transaction that spans awaits cannot interleave with
 *     another request on the same connection.
 *   - Postgres (Neon via @neondatabase/serverless when DATABASE_URL is set; PGlite in
 *     tests). Real BEGIN/COMMIT on one pooled client per transaction.
 *
 * Repositories write one SQL dialect (`?` placeholders, unquoted camelCase identifiers,
 * `RETURNING id`, `lower(x)` for case-insensitive compares). The Postgres backend:
 *   - rewrites `?` to `$1..$n`,
 *   - maps the lower-cased column names Postgres returns back to camelCase,
 *   - turns BIGINT strings (asaId, sessionAsa, amountMicroAlgos) into numbers,
 * so record shapes are identical on both backends.
 *
 * Code running inside `transaction(fn)` (tracked with AsyncLocalStorage) automatically
 * uses the transaction's connection, so repositories just keep calling `this.db`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type Database from 'better-sqlite3'

export type SqlDialect = 'sqlite' | 'postgres'
export type SqlParam = string | number | bigint | null | boolean

export interface SqlDb {
  readonly dialect: SqlDialect
  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>
  get<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | undefined>
  run(sql: string, params?: SqlParam[]): Promise<{ changes: number }>
  /** INSERT ... and return the new row id (appends `RETURNING id`). */
  insert(sql: string, params?: SqlParam[]): Promise<number>
  /** Atomic unit of work. Nested calls become savepoints. */
  transaction<T>(fn: () => Promise<T>): Promise<T>
  /** Run fn in a savepoint inside the current transaction (or a new transaction). A thrown error rolls back only fn. */
  savepoint<T>(fn: () => Promise<T>): Promise<T>
}

// ---------------------------------------------------------------------------
// Constraint errors (same meaning on both backends)
// ---------------------------------------------------------------------------

function errCode(e: unknown): string {
  const c = (e as { code?: unknown })?.code
  return typeof c === 'string' ? c : ''
}

export function isUniqueViolation(e: unknown): boolean {
  const c = errCode(e)
  return c === 'SQLITE_CONSTRAINT_UNIQUE' || c === 'SQLITE_CONSTRAINT_PRIMARYKEY' || c === '23505'
}

export function isForeignKeyViolation(e: unknown): boolean {
  const c = errCode(e)
  return c === 'SQLITE_CONSTRAINT_FOREIGNKEY' || c === '23503'
}

// ---------------------------------------------------------------------------
// Small async mutex
// ---------------------------------------------------------------------------

class Mutex {
  private tail: Promise<void> = Promise.resolve()

  async lock(): Promise<() => void> {
    let release!: () => void
    const next = new Promise<void>((r) => (release = r))
    const prev = this.tail
    this.tail = prev.then(() => next)
    await prev
    return release
  }
}

// ---------------------------------------------------------------------------
// SQLite backend
// ---------------------------------------------------------------------------

type SqliteTx = { depth: number; sp: number }

class SqliteSqlDb implements SqlDb {
  readonly dialect = 'sqlite' as const
  private mutex = new Mutex()
  private als = new AsyncLocalStorage<SqliteTx>()

  constructor(private raw: Database.Database) {}

  private async exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.als.getStore()) return fn()
    const release = await this.mutex.lock()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  all<T>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    return this.exclusive(() => this.raw.prepare(sql).all(...sqliteParams(params)) as T[])
  }

  get<T>(sql: string, params: SqlParam[] = []): Promise<T | undefined> {
    return this.exclusive(() => this.raw.prepare(sql).get(...sqliteParams(params)) as T | undefined)
  }

  run(sql: string, params: SqlParam[] = []): Promise<{ changes: number }> {
    return this.exclusive(() => ({ changes: this.raw.prepare(sql).run(...sqliteParams(params)).changes }))
  }

  insert(sql: string, params: SqlParam[] = []): Promise<number> {
    return this.exclusive(() => {
      const row = this.raw.prepare(`${sql} RETURNING id`).get(...sqliteParams(params)) as { id: number }
      return Number(row.id)
    })
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const cur = this.als.getStore()
    if (cur) return this.savepoint(fn)
    const release = await this.mutex.lock()
    try {
      this.raw.exec('BEGIN IMMEDIATE')
      try {
        const out = await this.als.run({ depth: 1, sp: 0 }, fn)
        this.raw.exec('COMMIT')
        return out
      } catch (e) {
        if (this.raw.inTransaction) this.raw.exec('ROLLBACK')
        throw e
      }
    } finally {
      release()
    }
  }

  async savepoint<T>(fn: () => Promise<T>): Promise<T> {
    const cur = this.als.getStore()
    if (!cur) return this.transaction(fn)
    const name = `sp_${++cur.sp}`
    this.raw.exec(`SAVEPOINT ${name}`)
    try {
      const out = await fn()
      this.raw.exec(`RELEASE SAVEPOINT ${name}`)
      return out
    } catch (e) {
      this.raw.exec(`ROLLBACK TO SAVEPOINT ${name}`)
      this.raw.exec(`RELEASE SAVEPOINT ${name}`)
      throw e
    }
  }
}

function sqliteParams(params: SqlParam[]): unknown[] {
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p))
}

const sqliteWrappers = new WeakMap<Database.Database, SqliteSqlDb>()

/** One shared SqlDb per better-sqlite3 connection (so all stores share its mutex). */
export function sqliteSqlDb(raw: Database.Database): SqlDb {
  let db = sqliteWrappers.get(raw)
  if (!db) {
    db = new SqliteSqlDb(raw)
    sqliteWrappers.set(raw, db)
  }
  return db
}

/** Accept either a SqlDb or a raw better-sqlite3 connection (tests and SQLiteService pass the raw one). */
export function toSqlDb(db: SqlDb | Database.Database): SqlDb {
  return isSqlDb(db) ? db : sqliteSqlDb(db)
}

function isSqlDb(db: unknown): db is SqlDb {
  return !!db && typeof db === 'object' && 'dialect' in db && typeof (db as SqlDb).insert === 'function'
}

// ---------------------------------------------------------------------------
// Postgres backend (Neon serverless Pool in the app; PGlite in tests)
// ---------------------------------------------------------------------------

export interface PgQueryResult {
  rows: Record<string, unknown>[]
  rowCount?: number | null
  affectedRows?: number
}

export interface PgClientLike {
  query(text: string, params?: unknown[]): Promise<PgQueryResult>
  release(): void
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>
  end?(): Promise<void>
}

/** Every camelCase column and alias the stores read. Postgres folds unquoted names to lower case. */
const CAMEL_COLUMNS = [
  'campusId', 'departmentId', 'createdAt', 'updatedAt', 'archivedAt', 'departmentCount', 'campusName',
  'courseCount', 'departmentName', 'campusCode', 'studentId', 'studentHash', 'walletAddress', 'linkedAt',
  'studentRowId', 'amountMicroAlgos', 'queuedAt', 'queuedBy', 'paymentJson', 'asaId', 'issuerAddress',
  'issuanceId', 'chainVerified', 'recordedAt', 'recordedBy', 'requestHash', 'courseId', 'sessionAsa',
  'hashVerified', 'noteJson', 'sealJson', 'approvedAt', 'approvedBy', 'sealTxId', 'sealedAt', 'sealedBy',
  'sealChainVerified', 'releasedAt', 'releasedBy', 'requestedAt', 'requestedBy', 'walletVerifiedAt', 'verifiedBy',
  'studentAddress', 'universityAddress', 'institutionName', 'contactName', 'contactTitle', 'contactEmail',
  'contactPhone', 'institutionWebsite', 'verificationDocuments', 'submittedAt', 'reviewedAt', 'reviewedBy',
  'rejectionReason', 'treasuryAddress', 'oldAddress', 'newAddress', 'changedBy', 'changedAt', 'adminTokenHash', 'expiresAt',
  'loginId', 'endedAt', 'leftGen',
]
const CAMEL_BY_LOWER = new Map(CAMEL_COLUMNS.map((c) => [c.toLowerCase(), c]))
/** BIGINT columns come back as strings from node-postgres / Neon; the stores use numbers. */
const NUMERIC_COLUMNS = new Set([
  'id', 'campusId', 'departmentId', 'departmentCount', 'courseCount', 'studentRowId', 'amountMicroAlgos',
  'asaId', 'issuanceId', 'chainVerified', 'courseId', 'sessionAsa', 'hashVerified', 'sealChainVerified', 'credits', 'leftGen',
])

function pgRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    const key = CAMEL_BY_LOWER.get(k) ?? k
    out[key] =
      v !== null && v !== undefined && NUMERIC_COLUMNS.has(key) && (typeof v === 'string' || typeof v === 'bigint')
        ? Number(v)
        : v
  }
  return out
}

/** `?` placeholders → `$1..$n`. The stores never put a literal `?` inside SQL strings. */
export function toPgPlaceholders(sql: string): string {
  let i = 0
  return sql.replace(/\?/g, () => `$${++i}`)
}

function pgParams(params: SqlParam[]): unknown[] {
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : typeof p === 'bigint' ? p.toString() : p))
}

type PgTx = { client: PgClientLike; sp: number }

export class PgSqlDb implements SqlDb {
  readonly dialect = 'postgres' as const
  private als = new AsyncLocalStorage<PgTx>()
  private ready: Promise<void> | null = null

  constructor(
    private pool: PgPoolLike,
    private init?: (db: PgSqlDb) => Promise<void>
  ) {}

  /** Run the schema setup once (lazily, on first use). */
  private async ensureReady(): Promise<void> {
    if (!this.init) return
    if (!this.ready) {
      const init = this.init
      this.ready = init(this).catch((e) => {
        this.ready = null
        throw e
      })
    }
    return this.ready
  }

  /** Used by the schema setup itself (skips ensureReady). */
  async rawQuery(sql: string, params: SqlParam[] = []): Promise<PgQueryResult> {
    const tx = this.als.getStore()
    if (tx) return tx.client.query(toPgPlaceholders(sql), pgParams(params))
    const client = await this.pool.connect()
    try {
      return await client.query(toPgPlaceholders(sql), pgParams(params))
    } finally {
      client.release()
    }
  }

  private async q(sql: string, params: SqlParam[] = []): Promise<PgQueryResult> {
    if (!this.als.getStore()) await this.ensureReady()
    return this.rawQuery(sql, params)
  }

  async all<T>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const r = await this.q(sql, params)
    return r.rows.map(pgRow) as T[]
  }

  async get<T>(sql: string, params: SqlParam[] = []): Promise<T | undefined> {
    const r = await this.q(sql, params)
    return r.rows[0] ? (pgRow(r.rows[0]) as T) : undefined
  }

  async run(sql: string, params: SqlParam[] = []): Promise<{ changes: number }> {
    const r = await this.q(sql, params)
    return { changes: Number(r.rowCount ?? r.affectedRows ?? 0) }
  }

  async insert(sql: string, params: SqlParam[] = []): Promise<number> {
    const r = await this.q(`${sql} RETURNING id`, params)
    return Number(r.rows[0]?.id)
  }

  async transaction<T>(fn: () => Promise<T>, opts: { skipReady?: boolean } = {}): Promise<T> {
    if (this.als.getStore()) return this.savepoint(fn)
    if (!opts.skipReady) await this.ensureReady()
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      try {
        const out = await this.als.run({ client, sp: 0 }, fn)
        await client.query('COMMIT')
        return out
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw e
      }
    } finally {
      client.release()
    }
  }

  async savepoint<T>(fn: () => Promise<T>): Promise<T> {
    const tx = this.als.getStore()
    if (!tx) return this.transaction(fn)
    const name = `sp_${++tx.sp}`
    await tx.client.query(`SAVEPOINT ${name}`)
    try {
      const out = await fn()
      await tx.client.query(`RELEASE SAVEPOINT ${name}`)
      return out
    } catch (e) {
      await tx.client.query(`ROLLBACK TO SAVEPOINT ${name}`)
      await tx.client.query(`RELEASE SAVEPOINT ${name}`)
      throw e
    }
  }

  async close(): Promise<void> {
    await this.pool.end?.()
  }
}

/**
 * Wrap a single-connection Postgres (PGlite) as a pool. connect() holds a mutex until
 * release(), so two transactions never share the one connection at the same time.
 */
export function singleConnectionPool(conn: {
  query(text: string, params?: unknown[]): Promise<PgQueryResult>
  close?(): Promise<void>
}): PgPoolLike {
  const mutex = new Mutex()
  return {
    async connect() {
      const release = await mutex.lock()
      let released = false
      return {
        query: (text, params) => conn.query(text, params),
        release: () => {
          if (!released) {
            released = true
            release()
          }
        },
      }
    },
    async end() {
      await conn.close?.()
    },
  }
}
