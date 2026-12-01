/**
 * University admin sessions are scoped to one or more campuses.
 *
 * Only SUPER_ADMIN_EMAIL_ALLOWLIST accounts are super admins and may read and
 * write every campus. If that list is empty, nobody is super admin (fail closed).
 *
 * University admins are limited to the campuses listed for their email in
 * ADMIN_CAMPUS_SCOPES. The value is a comma-separated list of email:campus
 * entries. A campus token is a numeric id or a campus code (case-insensitive).
 * Multiple campuses: advisor@example.edu:NTH+STH, or repeat the email.
 *
 * Scopes are re-read from the environment on every request, so a change takes
 * effect without waiting for the session cookie to expire. Super admins ignore
 * the map. A university admin with no entry cannot access any campus
 * (fail closed).
 */

import type { AdminSessionPayload } from '@/lib/admin-session-token'
import { AcademicError, type Campus } from '@/lib/academic-structure'
import type { CatalogStore } from '@/lib/storage/types'
import { campusScopeTokensFor, parseAdminCampusScopes } from '@/lib/admin-campus-scope-config'

export { campusScopeTokensFor, parseAdminCampusScopes } from '@/lib/admin-campus-scope-config'

export type CampusScope =
  | { type: 'all' }
  | { type: 'none' }
  | { type: 'tokens'; tokens: string[] }

export function campusScopeOf(session: Pick<AdminSessionPayload, 'isSuperAdmin' | 'email' | 'campusScopes'>): CampusScope {
  if (session.isSuperAdmin) return { type: 'all' }
  const tokens =
    session.campusScopes !== undefined
      ? session.campusScopes
      : campusScopeTokensFor(session.email, false)
  if (!tokens || tokens.length === 0) return { type: 'none' }
  return { type: 'tokens', tokens }
}

export function campusInScope(scope: CampusScope, campus: Pick<Campus, 'id' | 'code'>): boolean {
  if (scope.type === 'all') return true
  if (scope.type === 'none') return false
  const id = String(campus.id)
  const code = campus.code.trim().toLowerCase()
  return scope.tokens.some((t) => t === id || t.toLowerCase() === code)
}

export function assertCampusScope(
  session: Pick<AdminSessionPayload, 'isSuperAdmin' | 'email' | 'campusScopes'>,
  campus: Pick<Campus, 'id' | 'code'>,
  action = 'access'
): void {
  if (!campusInScope(campusScopeOf(session), campus)) {
    throw new AcademicError(403, `You do not have ${action} to this campus.`)
  }
}

function campusOfDepartment(store: CatalogStore, departmentId: number): Campus {
  const department = store.getDepartment(departmentId)
  return store.getCampus(department.campusId)
}

/**
 * Wrap a catalog store so a university admin can only read and write campuses
 * in their ADMIN_CAMPUS_SCOPES. Super admins pass through unchanged.
 */
export function withCampusScope(store: CatalogStore, session: AdminSessionPayload): CatalogStore {
  const scope = campusScopeOf(session)
  if (scope.type === 'all') return store

  const guard = (campus: Pick<Campus, 'id' | 'code'>, action?: string) => {
    assertCampusScope(session, campus, action)
  }

  return {
    listCampuses(opts) {
      return store.listCampuses(opts).filter((c) => campusInScope(scope, c))
    },
    getCampus(id) {
      const campus = store.getCampus(id)
      guard(campus)
      return campus
    },
    createCampus() {
      throw new AcademicError(403, 'Only a super admin can create a campus.')
    },
    updateCampus(id, input) {
      guard(store.getCampus(id), 'write access')
      return store.updateCampus(id, input)
    },
    archiveCampus(id) {
      guard(store.getCampus(id), 'write access')
      return store.archiveCampus(id)
    },
    unarchiveCampus(id) {
      guard(store.getCampus(id), 'write access')
      return store.unarchiveCampus(id)
    },

    listDepartments(campusId, opts) {
      if (campusId !== undefined) {
        guard(store.getCampus(campusId))
        return store.listDepartments(campusId, opts)
      }
      return store.listDepartments(undefined, opts).filter((d) => {
        try {
          return campusInScope(scope, store.getCampus(d.campusId))
        } catch {
          return false
        }
      })
    },
    getDepartment(id) {
      const department = store.getDepartment(id)
      guard(store.getCampus(department.campusId))
      return department
    },
    createDepartment(input) {
      const body = input && typeof input === 'object' ? (input as { campusId?: unknown }) : {}
      if (body.campusId !== undefined && body.campusId !== null) {
        const n = typeof body.campusId === 'string' && /^\d+$/.test(body.campusId.trim()) ? Number(body.campusId) : body.campusId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
          guard(store.getCampus(n), 'write access')
        }
      }
      return store.createDepartment(input)
    },
    updateDepartment(id, input) {
      const existing = store.getDepartment(id)
      guard(store.getCampus(existing.campusId), 'write access')
      const body = input && typeof input === 'object' ? (input as { campusId?: unknown }) : {}
      if (body.campusId !== undefined && body.campusId !== null) {
        const n = typeof body.campusId === 'string' && /^\d+$/.test(body.campusId.trim()) ? Number(body.campusId) : body.campusId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n !== existing.campusId) {
          guard(store.getCampus(n), 'write access')
        }
      }
      return store.updateDepartment(id, input)
    },
    archiveDepartment(id) {
      const department = store.getDepartment(id)
      guard(store.getCampus(department.campusId), 'write access')
      return store.archiveDepartment(id)
    },
    unarchiveDepartment(id) {
      const department = store.getDepartment(id)
      guard(store.getCampus(department.campusId), 'write access')
      return store.unarchiveDepartment(id)
    },

    listCourses(departmentId, opts) {
      if (departmentId !== undefined) {
        guard(campusOfDepartment(store, departmentId))
        return store.listCourses(departmentId, opts)
      }
      return store.listCourses(undefined, opts).filter((c) => {
        const campusId = c.campusId
        if (typeof campusId === 'number') {
          try {
            return campusInScope(scope, store.getCampus(campusId))
          } catch {
            return false
          }
        }
        try {
          return campusInScope(scope, campusOfDepartment(store, c.departmentId))
        } catch {
          return false
        }
      })
    },
    getCourse(id) {
      const course = store.getCourse(id)
      guard(campusOfDepartment(store, course.departmentId))
      return course
    },
    createCourse(input) {
      const body = input && typeof input === 'object' ? (input as { departmentId?: unknown }) : {}
      if (body.departmentId !== undefined && body.departmentId !== null) {
        const n =
          typeof body.departmentId === 'string' && /^\d+$/.test(body.departmentId.trim())
            ? Number(body.departmentId)
            : body.departmentId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
          guard(campusOfDepartment(store, n), 'write access')
        }
      }
      return store.createCourse(input)
    },
    updateCourse(id, input) {
      const existing = store.getCourse(id)
      guard(campusOfDepartment(store, existing.departmentId), 'write access')
      const body = input && typeof input === 'object' ? (input as { departmentId?: unknown }) : {}
      if (body.departmentId !== undefined && body.departmentId !== null) {
        const n =
          typeof body.departmentId === 'string' && /^\d+$/.test(body.departmentId.trim())
            ? Number(body.departmentId)
            : body.departmentId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n !== existing.departmentId) {
          guard(campusOfDepartment(store, n), 'write access')
        }
      }
      return store.updateCourse(id, input)
    },
    archiveCourse(id) {
      const course = store.getCourse(id)
      guard(campusOfDepartment(store, course.departmentId), 'write access')
      return store.archiveCourse(id)
    },
    unarchiveCourse(id) {
      const course = store.getCourse(id)
      guard(campusOfDepartment(store, course.departmentId), 'write access')
      return store.unarchiveCourse(id)
    },
  }
}
