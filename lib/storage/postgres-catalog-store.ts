import { AcademicStructureRepo } from '../academic-structure'
import type { SqlDb } from './sql-db'
import { getPostgresSqlDb } from './postgres'
import type { CatalogStore } from './types'

/**
 * Postgres/Neon adapter for CatalogStore. Same repository code as SQLite, on the
 * async SqlDb layer; the Postgres schema is created lazily on first use.
 * Pass a connection string (app) or an existing SqlDb (tests use PGlite).
 */
export function createPostgresCatalogStore(target: string | SqlDb): CatalogStore {
  return new AcademicStructureRepo(typeof target === 'string' ? getPostgresSqlDb(target) : target)
}
