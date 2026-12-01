import { getSQLiteService } from '../sqlite-service'
import { createPostgresCatalogStore } from './postgres-catalog-store'
import { createSqliteCatalogStore } from './sqlite-catalog-store'
import type { CatalogStore } from './types'

export type { CatalogStore, CatalogListOptions, Campus, Department, AcademicCourse } from './types'
export { createPostgresCatalogStore, POSTGRES_CATALOG_NOT_IMPLEMENTED } from './postgres-catalog-store'
export { createSqliteCatalogStore, SqliteCatalogStore } from './sqlite-catalog-store'

let store: CatalogStore | null = null

/**
 * Pick a catalog store from env:
 *   - DATABASE_URL set  → Postgres/Neon adapter (not implemented yet; throws)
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
    return createPostgresCatalogStore()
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
