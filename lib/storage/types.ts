import type {
  AcademicCourse,
  Campus,
  CatalogListOptions,
  Department,
} from '../academic-structure'

export type { AcademicCourse, Campus, CatalogListOptions, Department }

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
  listCampuses(opts?: CatalogListOptions): Campus[]
  getCampus(id: number): Campus
  createCampus(input: unknown): Campus
  updateCampus(id: number, input: unknown): Campus
  archiveCampus(id: number): Campus
  unarchiveCampus(id: number): Campus

  listDepartments(campusId?: number, opts?: CatalogListOptions): Department[]
  getDepartment(id: number): Department
  createDepartment(input: unknown): Department
  updateDepartment(id: number, input: unknown): Department
  archiveDepartment(id: number): Department
  unarchiveDepartment(id: number): Department

  listCourses(departmentId?: number, opts?: CatalogListOptions): AcademicCourse[]
  getCourse(id: number): AcademicCourse
  createCourse(input: unknown): AcademicCourse
  updateCourse(id: number, input: unknown): AcademicCourse
  archiveCourse(id: number): AcademicCourse
  unarchiveCourse(id: number): AcademicCourse
}
