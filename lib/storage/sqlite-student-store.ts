import { StudentRecordsRepo } from '../student-records'
import { SQLiteService } from '../sqlite-service'
import type { StudentStore } from './student-types'

export function createSqliteStudentStore(dbPath?: string): StudentStore {
  return new SQLiteService(dbPath).getStudentRepo()
}

export { StudentRecordsRepo as SqliteStudentStore }
