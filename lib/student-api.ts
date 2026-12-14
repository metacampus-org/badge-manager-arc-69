import { NextRequest, NextResponse } from 'next/server'
import { requireAdminSession } from '@/lib/server-auth'
import { AcademicError } from '@/lib/academic-structure'
import { getCatalogStore, getStudentStore, type StudentStore } from '@/lib/storage'
import { assertCampusScope } from '@/lib/admin-campus-scope'
import type { AdminSessionPayload } from '@/lib/admin-session-token'
import type { StudentRecord } from '@/lib/storage/student-types'

export async function studentRoute(
  request: NextRequest,
  handler: (store: StudentStore, session: AdminSessionPayload) => unknown | Promise<unknown>,
  successStatus = 200,
  options: { allowTreasuryLogin?: boolean } = {}
): Promise<NextResponse> {
  const auth = await requireAdminSession(request, { allowTreasuryLogin: options.allowTreasuryLogin === true })
  if (!auth.ok) return auth.response

  try {
    const store = getStudentStore()
    const data = await handler(store, auth.session)
    if (successStatus === 204) return new NextResponse(null, { status: 204 })
    return NextResponse.json({ success: true, data }, { status: successStatus })
  } catch (error) {
    if (error instanceof AcademicError) {
      return NextResponse.json(
        { success: false, error: error.message, ...(error.details || {}) },
        { status: error.status }
      )
    }
    console.error('[student-api] unexpected error:', error)
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * studentRoute that a Treasury-only login may also use (scoped to its campus by the
 * assertCampusIdAccess calls in the handler): badge-request view, verify, approve, seal and release.
 */
export function campusRequestRoute(
  request: NextRequest,
  handler: (store: StudentStore, session: AdminSessionPayload) => unknown | Promise<unknown>,
  successStatus = 200
): Promise<NextResponse> {
  return studentRoute(request, handler, successStatus, { allowTreasuryLogin: true })
}

/** Async (the store is async): callers MUST await it, or the scope check would not block. */
export async function assertStudentCampusAccess(session: AdminSessionPayload, student: StudentRecord): Promise<void> {
  const campus = await getCatalogStore().getCampus(student.campusId)
  assertCampusScope(session, campus, 'access')
}

/** Async (the store is async): callers MUST await it, or the scope check would not block. */
export async function assertCampusIdAccess(session: AdminSessionPayload, campusId: number, action = 'access'): Promise<void> {
  const campus = await getCatalogStore().getCampus(campusId)
  assertCampusScope(session, campus, action)
}

export async function studentMethodNotAllowed(
  request: NextRequest,
  message: string,
  allow: string
): Promise<NextResponse> {
  const auth = await requireAdminSession(request, { allowTreasuryLogin: true })
  if (!auth.ok) return auth.response
  return NextResponse.json({ success: false, error: message }, { status: 405, headers: { Allow: allow } })
}
