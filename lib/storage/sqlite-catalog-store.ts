import { AcademicStructureRepo } from '../academic-structure'
import { SQLiteService } from '../sqlite-service'
import type { CatalogStore } from './types'

/**
 * Local SQLite adapter. Reuses the existing better-sqlite3 schema and
 * AcademicStructureRepo (campuses / departments / courses, including archivedAt).
 */
export function createSqliteCatalogStore(dbPath?: string): CatalogStore {
  return new SQLiteService(dbPath).getAcademicRepo()
}

export { AcademicStructureRepo as SqliteCatalogStore }
