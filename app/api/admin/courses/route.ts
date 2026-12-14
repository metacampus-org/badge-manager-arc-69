import { NextRequest } from 'next/server'
import { academicMethodNotAllowed, academicRoute, optionalQueryFlag, optionalQueryId, readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/admin/courses?departmentId=<id>&includeArchived=true — list (admin session required) */
export async function GET(request: NextRequest) {
  return academicRoute(request, (repo) => {
    const f = optionalQueryId(request, 'departmentId')
    return repo.listCourses(
      f === undefined ? undefined : parseId(f, 'departmentId'),
      { includeArchived: optionalQueryFlag(request, 'includeArchived') }
    )
  })
}

/** POST /api/admin/courses — create (201) */
export async function POST(request: NextRequest) {
  return academicRoute(request, async (repo) => repo.createCourse(await readJson(request)), 201)
}

export async function DELETE(request: NextRequest) {
  return academicMethodNotAllowed(
    request,
    'Deleting is not permitted. Archive the course instead.',
    'GET, POST'
  )
}
