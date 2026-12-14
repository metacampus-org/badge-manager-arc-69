import type {
  AcademicCourse,
  Campus,
  CampusTreasuryChange,
  CampusTreasuryUpdate,
  CatalogListOptions,
  Department,
} from '../academic-structure'

export type { AcademicCourse, Campus, CampusTreasuryChange, CampusTreasuryUpdate, CatalogListOptions, Department }

/**
 * Writable catalog of campuses, departments and courses.
 *
 * There is no delete method for any of these entities. Courses are never
 * deleted; call archiveCourse / unarchiveCourse instead. Campuses and
 * departments are also archived (not deleted) because courses reference them.
 * List methods hide archived rows unless includeArchived is true. get* still
 * returns an archived row so it can be unarchived or inspected.
 */
export interface CatalogStore {
  // Every method is async: SQLite (default) or Postgres when DATABASE_URL is set.
  listCampuses(opts?: CatalogListOptions): Promise<Campus[]>
  getCampus(id: number): Promise<Campus>
  createCampus(input: unknown): Promise<Campus>
  updateCampus(id: number, input: unknown): Promise<Campus>
  archiveCampus(id: number): Promise<Campus>
  unarchiveCampus(id: number): Promise<Campus>
  /** Super admin only (withCampusScope refuses it for university admins). Writes an audit row. */
  setCampusTreasury(id: number, input: unknown, actor: string | null, network: string): Promise<CampusTreasuryUpdate>
  listCampusTreasuryHistory(id: number): Promise<CampusTreasuryChange[]>

  listDepartments(campusId?: number, opts?: CatalogListOptions): Promise<Department[]>
  getDepartment(id: number): Promise<Department>
  createDepartment(input: unknown): Promise<Department>
  updateDepartment(id: number, input: unknown): Promise<Department>
  archiveDepartment(id: number): Promise<Department>
  unarchiveDepartment(id: number): Promise<Department>

  listCourses(departmentId?: number, opts?: CatalogListOptions): Promise<AcademicCourse[]>
  getCourse(id: number): Promise<AcademicCourse>
  createCourse(input: unknown): Promise<AcademicCourse>
  updateCourse(id: number, input: unknown): Promise<AcademicCourse>
  archiveCourse(id: number): Promise<AcademicCourse>
  unarchiveCourse(id: number): Promise<AcademicCourse>
}
