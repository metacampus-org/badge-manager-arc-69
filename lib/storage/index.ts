import { getSQLiteService } from '../sqlite-service'
import { createPostgresCatalogStore } from './postgres-catalog-store'
import { createSqliteCatalogStore } from './sqlite-catalog-store'
import { createPostgresStudentStore } from './postgres-student-store'
import { createSqliteStudentStore } from './sqlite-student-store'
import type { CatalogStore } from './types'
import type { StudentStore } from './student-types'
import { BadgeIssuanceRepo } from '../badge-issuance'
import { BadgeRequestRepo } from '../badge-requests'
import { TreasuryAuthSessionRepo } from '../treasury-auth-store'
import { UniversityRecordsRepo } from '../university-records'
import { databaseUrlFromEnv, getPostgresSqlDb } from './postgres'
import { sqliteSqlDb, type SqlDb } from './sql-db'

export type { CatalogStore, CatalogListOptions, Campus, Department, AcademicCourse } from './types'
export { createPostgresCatalogStore } from './postgres-catalog-store'
export { createPgSqlDb, createPgSqlDbWithoutSchema, createNeonSqlDb, getPostgresSqlDb, resetPostgresSqlDbForTests } from './postgres'
export { ensurePostgresSchema, readPostgresSchemaVersion, POSTGRES_SCHEMA_STATEMENTS, POSTGRES_SCHEMA_VERSION } from './postgres-schema'
export { singleConnectionPool, sqliteSqlDb, toSqlDb, isUniqueViolation, isForeignKeyViolation } from './sql-db'
export type { SqlDb, PgPoolLike } from './sql-db'
export { createSqliteCatalogStore, SqliteCatalogStore } from './sqlite-catalog-store'

let store: CatalogStore | null = null

/**
 * Pick a catalog store from env:
 *   - DATABASE_URL set  → Postgres/Neon adapter (@neondatabase/serverless Pool; schema created lazily)
 *   - otherwise         → local SQLite (SQLITE_DB_PATH or the default file)
 *
 * Pass databaseUrl: null to force SQLite even if DATABASE_URL is in the environment
 * (used by tests). An explicit dbPath opens its own SQLite file (not the app singleton).
 */
export function createCatalogStore(options?: {
  dbPath?: string
  databaseUrl?: string | null
}): CatalogStore {
  const url = options && 'databaseUrl' in options ? options.databaseUrl : process.env.DATABASE_URL
  if (typeof url === 'string' && url.trim()) {
    return createPostgresCatalogStore(url.trim())
  }
  if (options?.dbPath) {
    return createSqliteCatalogStore(options.dbPath)
  }
  return getSQLiteService().getAcademicRepo()
}

/** App singleton. Opens one SQLite connection (shared with getSQLiteService). */
export function getCatalogStore(dbPath?: string): CatalogStore {
  if (!store) {
    store = createCatalogStore({ dbPath })
  }
  return store
}

/** Test-only: drop the catalog singleton so the next getCatalogStore() rebuilds it. */
export function resetCatalogStoreForTests(): void {
  store = null
}

export type { StudentStore, StudentRecord, StudentImportResult, TreasurySeedRecord, UnsignedSeedPayment } from './student-types'
export { STUDENT_IMPORT_ROW_CAP, TREASURY_SEED_NOTE, DEFAULT_TREASURY_SEED_ALGO } from './student-types'
export { createPostgresStudentStore } from './postgres-student-store'
export { createSqliteStudentStore, SqliteStudentStore } from './sqlite-student-store'

let studentStore: StudentStore | null = null

export function createStudentStore(options?: {
  dbPath?: string
  databaseUrl?: string | null
}): StudentStore {
  const url = options && 'databaseUrl' in options ? options.databaseUrl : process.env.DATABASE_URL
  if (typeof url === 'string' && url.trim()) {
    return createPostgresStudentStore(url.trim())
  }
  if (options?.dbPath) {
    return createSqliteStudentStore(options.dbPath)
  }
  return getSQLiteService().getStudentRepo()
}

export function getStudentStore(dbPath?: string): StudentStore {
  if (!studentStore) {
    studentStore = createStudentStore({ dbPath })
  }
  return studentStore
}

export function resetStudentStoreForTests(): void {
  studentStore = null
}

// Badge issuances (approved badge requests → unsigned seal group) and off-chain badge requests
// Same backend choice as the catalog: Postgres (shared Neon pool) when DATABASE_URL is set.
export { BadgeIssuanceRepo } from '../badge-issuance'
let badgeIssuanceStore: BadgeIssuanceRepo | null = null

export function getBadgeIssuanceStore(): BadgeIssuanceRepo {
  if (!badgeIssuanceStore) {
    const url = databaseUrlFromEnv()
    badgeIssuanceStore = url
      ? new BadgeIssuanceRepo(getPostgresSqlDb(url))
      : getSQLiteService().getBadgeIssuanceRepo()
  }
  return badgeIssuanceStore
}

export function resetBadgeIssuanceStoreForTests(): void {
  badgeIssuanceStore = null
}

export { BadgeRequestRepo } from '../badge-requests'
let badgeRequestStore: BadgeRequestRepo | null = null

export function getBadgeRequestStore(): BadgeRequestRepo {
  if (!badgeRequestStore) {
    const url = databaseUrlFromEnv()
    badgeRequestStore = url ? new BadgeRequestRepo(getPostgresSqlDb(url)) : getSQLiteService().getBadgeRequestRepo()
  }
  return badgeRequestStore
}

export function resetBadgeRequestStoreForTests(): void {
  badgeRequestStore = null
}

// Pending campus Treasury sign-ins. Same backend choice; kept in the database so any instance can complete one.
export { TreasuryAuthSessionRepo } from '../treasury-auth-store'
let treasuryAuthStore: TreasuryAuthSessionRepo | null = null

export function getTreasuryAuthStore(): TreasuryAuthSessionRepo {
  if (!treasuryAuthStore) {
    const url = databaseUrlFromEnv()
    treasuryAuthStore = url ? new TreasuryAuthSessionRepo(getPostgresSqlDb(url)) : getSQLiteService().getTreasuryAuthRepo()
  }
  return treasuryAuthStore
}

/** The SqlDb behind the Treasury sign-in store (Postgres when DATABASE_URL is set, else SQLite). */
export async function getTreasuryAuthDb(): Promise<SqlDb> {
  const url = databaseUrlFromEnv()
  if (url) return getPostgresSqlDb(url)
  return sqliteSqlDb(getSQLiteService().database)
}

export function resetTreasuryAuthStoreForTests(): void {
  treasuryAuthStore = null
}

// University sign-ups and transcripts. Same backend choice: Postgres (shared Neon pool) when DATABASE_URL is set.
export { UniversityRecordsRepo, PendingSignupExistsError } from '../university-records'
let universityStore: UniversityRecordsRepo | null = null

export function getUniversityStore(): UniversityRecordsRepo {
  if (!universityStore) {
    const url = databaseUrlFromEnv()
    universityStore = url ? new UniversityRecordsRepo(getPostgresSqlDb(url)) : getSQLiteService().getUniversityRepo()
  }
  return universityStore
}

export function resetUniversityStoreForTests(): void {
  universityStore = null
}
