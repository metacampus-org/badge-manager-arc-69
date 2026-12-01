import { AcademicError } from '../academic-structure'
import { POSTGRES_CATALOG_NOT_IMPLEMENTED } from './postgres-catalog-store'
import type { StudentStore } from './student-types'

export function createPostgresStudentStore(): StudentStore {
  throw new AcademicError(501, POSTGRES_CATALOG_NOT_IMPLEMENTED)
}
