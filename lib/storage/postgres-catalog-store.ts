import { AcademicError } from '../academic-structure'
import type { CatalogStore } from './types'

/**
 * TODO(sprint 0.1.7 follow-up): implement a Neon Postgres adapter that
 * satisfies CatalogStore (and StudentStore) when DATABASE_URL is set. Do not
 * add a `pg` import until that adapter is written. The factory fails closed
 * (throws 501) rather than silently falling back to a local SQLite file.
 */
export const POSTGRES_CATALOG_NOT_IMPLEMENTED =
  'Postgres storage (DATABASE_URL) is not implemented yet for catalog, student or badge records. Unset DATABASE_URL to use the local SQLite adapter (SQLITE_DB_PATH), or wait for the Neon Postgres adapter.'

export function createPostgresCatalogStore(): CatalogStore {
  throw new AcademicError(501, POSTGRES_CATALOG_NOT_IMPLEMENTED)
}
