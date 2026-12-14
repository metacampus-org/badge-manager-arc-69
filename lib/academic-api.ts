import { NextRequest, NextResponse } from 'next/server'
import { requireAdminSession } from '@/lib/server-auth'
import { AcademicError } from '@/lib/academic-structure'
import { getCatalogStore, type CatalogStore } from '@/lib/storage'
import { withCampusScope } from '@/lib/admin-campus-scope'
import type { AdminSessionPayload } from '@/lib/admin-session-token'

/**
 * Shared wrapper for /api/admin/{campuses,departments,courses} routes.
 * - 401 unless a valid metacampus-auth Google admin session is present
 *   (signed x-metacampus-admin-token header or mc_admin_session cookie).
 * - AcademicError → its status (400 / 404 / 405 / 409); anything else → 500.
 */
export async function academicRoute(
  request: NextRequest,
  handler: (repo: CatalogStore, session: AdminSessionPayload) => unknown | Promise<unknown>,
  successStatus = 200
): Promise<NextResponse> {
  // A Treasury-only login may use these routes, scoped to the campuses with that Treasury by withCampusScope.
  const auth = await requireAdminSession(request, { allowTreasuryLogin: true })
  if (!auth.ok) return auth.response

  try {
    const repo = withCampusScope(getCatalogStore(), auth.session)
    const data = await handler(repo, auth.session)
    if (successStatus === 204) return new NextResponse(null, { status: 204 })
    return NextResponse.json({ success: true, data }, { status: successStatus })
  } catch (error) {
    if (error instanceof AcademicError) {
      return NextResponse.json(
        { success: false, error: error.message, ...(error.details || {}) },
        { status: error.status }
      )
    }
    console.error('[academic-api] unexpected error:', error)
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 })
  }
}

/** Parse a JSON body; invalid JSON → 400. */
export async function readJson(request: NextRequest): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    throw new AcademicError(400, 'Request body must be valid JSON')
  }
}

/** Optional positive-integer query param; empty/missing → undefined. */
export function optionalQueryId(request: NextRequest, name: string): string | undefined {
  const v = request.nextUrl.searchParams.get(name)
  return v === null || v === '' ? undefined : v
}

/** Optional boolean query flag (1/true/yes/on). Missing or anything else → false. */
export function optionalQueryFlag(request: NextRequest, name: string): boolean {
  const v = request.nextUrl.searchParams.get(name)
  if (v === null || v === '') return false
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())
}

/**
 * DELETE is not offered for the academic catalog. Auth is still required so
 * unauthenticated DELETE stays 401 (middleware and this helper agree).
 */
export async function academicMethodNotAllowed(
  request: NextRequest,
  message: string,
  allow: string
): Promise<NextResponse> {
  const auth = await requireAdminSession(request, { allowTreasuryLogin: true })
  if (!auth.ok) return auth.response
  return NextResponse.json({ success: false, error: message }, { status: 405, headers: { Allow: allow } })
}
