import { NextRequest } from 'next/server'
import { optionalQueryFlag, optionalQueryId, readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { campusScopeOf, campusInScope } from '@/lib/admin-campus-scope'
import { getCatalogStore } from '@/lib/storage'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/students — list (admin session required). ?campusId=&includeArchived=true */
export async function GET(request: NextRequest) {
  return studentRoute(request, (store, session) => {
    const rawCampus = optionalQueryId(request, 'campusId')
    if (rawCampus !== undefined) {
      const campusId = parseId(rawCampus, 'campusId')
      assertCampusIdAccess(session, campusId)
      return store.listStudents(campusId, { includeArchived: optionalQueryFlag(request, 'includeArchived') })
    }
    const all = store.listStudents(undefined, { includeArchived: optionalQueryFlag(request, 'includeArchived') })
    const scope = campusScopeOf(session)
    if (scope.type === 'all') return all
    const catalog = getCatalogStore()
    return all.filter((s) => {
      try {
        return campusInScope(scope, catalog.getCampus(s.campusId))
      } catch {
        return false
      }
    })
  })
}

/** POST /api/students — single create with Student ID (201) */
export async function POST(request: NextRequest) {
  return studentRoute(
    request,
    async (store, session) => {
      const body = await readJson(request)
      const campusId = body && typeof body === 'object' && !Array.isArray(body) ? (body as { campusId?: unknown }).campusId : undefined
      if (campusId !== undefined && campusId !== null) {
        const n = typeof campusId === 'string' && /^\d+$/.test(campusId.trim()) ? Number(campusId) : campusId
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
          assertCampusIdAccess(session, n, 'write access')
        }
      }
      return store.createStudent(body)
    },
    201
  )
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Students cannot be deleted; archive them instead.', 'GET, POST')
}
