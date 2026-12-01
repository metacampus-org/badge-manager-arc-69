import type { CatalogStore } from './types'

/**
 * TODO(sprint 0.1.7 item 1 follow-up): implement a Neon Postgres adapter that
 * satisfies CatalogStore when DATABASE_URL is set. Do not add a `pg` import
 * until that adapter is written. The factory fails closed (throws) rather
 * than silently falling back to a local SQLite file.
 */
export const POSTGRES_CATALOG_NOT_IMPLEMENTED =
  'Postgres catalog store is not implemented yet. Unset DATABASE_URL to use the local SQLite adapter (SQLITE_DB_PATH), or wait for the Neon Postgres adapter.'

export function createPostgresCatalogStore(): CatalogStore {
  throw new Error(POSTGRES_CATALOG_NOT_IMPLEMENTED)
}
