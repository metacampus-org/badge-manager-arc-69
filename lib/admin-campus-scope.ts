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
 *
 * A Treasury-only login (provider 'treasury', lib/treasury-login.ts) is scoped by campus id to the
 * every campus whose Treasury signed in. It may edit that campus and manage its departments and
 * courses, but not create, archive or unarchive campuses or set a Treasury address.
 */

import type { AdminSessionPayload } from '@/lib/admin-session-token'
import { AcademicError, type Campus } from '@/lib/academic-structure'
import type { CatalogStore } from '@/lib/storage/types'
import { campusScopeTokensFor, parseAdminCampusScopes } from '@/lib/admin-campus-scope-config'
import { DEMO_READ_ONLY_MESSAGE, isDemoReadOnly } from '@/lib/demo-mode'

export { campusScopeTokensFor, parseAdminCampusScopes } from '@/lib/admin-campus-scope-config'

/** 403 text when a university admin tries to set or change a campus Treasury address. */
/** 403 text when a non-super session tries to change a campus code. */
export const CAMPUS_CODE_SUPER_ADMIN_ONLY = 'Only a super admin can change a campus code.'

export const CAMPUS_TREASURY_SUPER_ADMIN_ONLY = 'Only a super admin can set or change a campus Treasury address.'

/** 403 text when a Treasury-only login tries to archive or unarchive its campus. */
export const CAMPUS_ARCHIVE_NOT_FOR_TREASURY_LOGIN = 'A campus Treasury sign-in can edit its campus but not archive or unarchive it.'

export type CampusScope =
  | { type: 'all' }
  | { type: 'none' }
  | { type: 'tokens'; tokens: string[] }
  | { type: 'ids'; ids: number[] }

type ScopeSession = Pick<AdminSessionPayload, 'isSuperAdmin' | 'email' | 'campusScopes'> &
  Partial<Pick<AdminSessionPayload, 'provider' | 'campusId' | 'campusIds'>>

export function isTreasuryLoginSession(session: Partial<Pick<AdminSessionPayload, 'provider'>>): boolean {
  return session.provider === 'treasury'
}

export function campusScopeOf(session: ScopeSession): CampusScope {
  if (session.provider === 'treasury') {
    // Never a super admin, and never matched by campus code: campus ids only. The set is every active
    // campus whose resolved Treasury is the signer, as computed for this request.
    const valid = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    if (Array.isArray(session.campusIds)) {
      const ids = session.campusIds.filter(valid)
      return ids.length ? { type: 'ids', ids } : { type: 'none' }
    }
    const id = session.campusId
    return valid(id) ? { type: 'ids', ids: [id] } : { type: 'none' }
  }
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
  if (scope.type === 'ids') return scope.ids.includes(campus.id)
  const id = String(campus.id)
  const code = campus.code.trim().toLowerCase()
  return scope.tokens.some((t) => t === id || t.toLowerCase() === code)
}

export function assertCampusScope(
  session: ScopeSession,
  campus: Pick<Campus, 'id' | 'code'>,
  action = 'access'
): void {
  if (!campusInScope(campusScopeOf(session), campus)) {
    throw new AcademicError(403, `You do not have ${action} to this campus.`)
  }
}

async function campusOfDepartment(store: CatalogStore, departmentId: number): Promise<Campus> {
  const department = await store.getDepartment(departmentId)
  return store.getCampus(department.campusId)
}

/** Async filter: keep rows whose predicate resolves true (errors count as false). */
async function filterAsync<T>(rows: T[], pred: (row: T) => Promise<boolean>): Promise<T[]> {
  const keep = await Promise.all(rows.map((r) => pred(r).catch(() => false)))
  return rows.filter((_, i) => keep[i])
}

/**
 * Wrap a catalog store so a university admin can only read and write campuses
 * in their ADMIN_CAMPUS_SCOPES. Super admins pass through unchanged.
 */
export function withCampusScope(store: CatalogStore, session: AdminSessionPayload): CatalogStore {
  const scope = campusScopeOf(session)
  if (scope.type === 'all') return store
  const treasuryLogin = isTreasuryLoginSession(session)

  const guard = (campus: Pick<Campus, 'id' | 'code'>, action?: string) => {
    assertCampusScope(session, campus, action)
  }

  return {
    async listCampuses(opts) {
      return (await store.listCampuses(opts)).filter((c) => campusInScope(scope, c))
    },
    async getCampus(id) {
      const campus = await store.getCampus(id)
      guard(campus)
      return campus
    },
    async createCampus() {
      throw new AcademicError(403, 'Only a super admin can create a campus.')
    },
    async updateCampus(id, input) {
      const existing = await store.getCampus(id)
      guard(existing, 'write access')
      // L1: a campus code is a scope token in ADMIN_CAMPUS_SCOPES, so only a super admin changes it.
      if (input && typeof input === 'object' && 'code' in input) {
        const next = String((input as { code?: unknown }).code ?? '').trim().toLowerCase()
        if (next !== existing.code.trim().toLowerCase()) throw new AcademicError(403, CAMPUS_CODE_SUPER_ADMIN_ONLY)
      }
      // Demo mode: campus edits by non-super sessions are blocked like the other demo blocks.
      if (isDemoReadOnly()) throw new AcademicError(503, DEMO_READ_ONLY_MESSAGE)
      return store.updateCampus(id, input)
    },
    async archiveCampus(id) {
      guard(await store.getCampus(id), 'write access')
      if (treasuryLogin) throw new AcademicError(403, CAMPUS_ARCHIVE_NOT_FOR_TREASURY_LOGIN)
      return store.archiveCampus(id)
    },
    async unarchiveCampus(id) {
      guard(await store.getCampus(id), 'write access')
      if (treasuryLogin) throw new AcademicError(403, CAMPUS_ARCHIVE_NOT_FOR_TREASURY_LOGIN)
      return store.unarchiveCampus(id)
    },
    async setCampusTreasury() {
      throw new AcademicError(403, CAMPUS_TREASURY_SUPER_ADMIN_ONLY)
    },
    async listCampusTreasuryHistory(id) {
      guard(await store.getCampus(id))
      return store.listCampusTreasuryHistory(id)
    },

    async listDepartments(campusId, opts) {
      if (campusId !== undefined) {
        guard(await store.getCampus(campusId))
        return store.listDepartments(campusId, opts)
      }
      return filterAsync(await store.listDepartments(undefined, opts), async (d) =>
        campusInScope(scope, await store.getCampus(d.campusId))
      )
    },
    async getDepartment(id) {
      const department = await store.getDepartment(id)
      guard(await store.getCampus(department.campusId))
      return department
    },
    async createDepartment(input) {
      const body = input && typeof input === 'object' ? (input as { campusId?: unknown }) : {}
      if (body.campusId !== undefined && body.campusId !== null) {
        const n = typeof body.campusId === 'string' && /^\d+$/.test(body.campusId.trim()) ? Number(body.campusId) : body.campusId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
          guard(await store.getCampus(n), 'write access')
        }
      }
      return store.createDepartment(input)
    },
    async updateDepartment(id, input) {
      const existing = await store.getDepartment(id)
      guard(await store.getCampus(existing.campusId), 'write access')
      const body = input && typeof input === 'object' ? (input as { campusId?: unknown }) : {}
      if (body.campusId !== undefined && body.campusId !== null) {
        const n = typeof body.campusId === 'string' && /^\d+$/.test(body.campusId.trim()) ? Number(body.campusId) : body.campusId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n !== existing.campusId) {
          guard(await store.getCampus(n), 'write access')
        }
      }
      return store.updateDepartment(id, input)
    },
    async archiveDepartment(id) {
      const department = await store.getDepartment(id)
      guard(await store.getCampus(department.campusId), 'write access')
      return store.archiveDepartment(id)
    },
    async unarchiveDepartment(id) {
      const department = await store.getDepartment(id)
      guard(await store.getCampus(department.campusId), 'write access')
      return store.unarchiveDepartment(id)
    },

    async listCourses(departmentId, opts) {
      if (departmentId !== undefined) {
        guard(await campusOfDepartment(store, departmentId))
        return store.listCourses(departmentId, opts)
      }
      return filterAsync(await store.listCourses(undefined, opts), async (c) => {
        const campusId = c.campusId
        if (typeof campusId === 'number') return campusInScope(scope, await store.getCampus(campusId))
        return campusInScope(scope, await campusOfDepartment(store, c.departmentId))
      })
    },
    async getCourse(id) {
      const course = await store.getCourse(id)
      guard(await campusOfDepartment(store, course.departmentId))
      return course
    },
    async createCourse(input) {
      const body = input && typeof input === 'object' ? (input as { departmentId?: unknown }) : {}
      if (body.departmentId !== undefined && body.departmentId !== null) {
        const n =
          typeof body.departmentId === 'string' && /^\d+$/.test(body.departmentId.trim())
            ? Number(body.departmentId)
            : body.departmentId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
          guard(await campusOfDepartment(store, n), 'write access')
        }
      }
      return store.createCourse(input)
    },
    async updateCourse(id, input) {
      const existing = await store.getCourse(id)
      guard(await campusOfDepartment(store, existing.departmentId), 'write access')
      const body = input && typeof input === 'object' ? (input as { departmentId?: unknown }) : {}
      if (body.departmentId !== undefined && body.departmentId !== null) {
        const n =
          typeof body.departmentId === 'string' && /^\d+$/.test(body.departmentId.trim())
            ? Number(body.departmentId)
            : body.departmentId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n !== existing.departmentId) {
          guard(await campusOfDepartment(store, n), 'write access')
        }
      }
      return store.updateCourse(id, input)
    },
    async archiveCourse(id) {
      const course = await store.getCourse(id)
      guard(await campusOfDepartment(store, course.departmentId), 'write access')
      return store.archiveCourse(id)
    },
    async unarchiveCourse(id) {
      const course = await store.getCourse(id)
      guard(await campusOfDepartment(store, course.departmentId), 'write access')
      return store.unarchiveCourse(id)
    },
  }
}
