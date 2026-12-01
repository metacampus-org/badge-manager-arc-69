import { StudentRecordsRepo } from '../student-records'
import type { SqlDb } from './sql-db'
import { getPostgresSqlDb } from './postgres'
import type { StudentStore } from './student-types'

/** Postgres/Neon adapter for StudentStore (connection string in the app, a SqlDb in tests). */
export function createPostgresStudentStore(target: string | SqlDb): StudentStore {
  return new StudentRecordsRepo(typeof target === 'string' ? getPostgresSqlDb(target) : target)
}
