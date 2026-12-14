import { NextRequest } from 'next/server'
import { academicMethodNotAllowed, academicRoute, optionalQueryFlag, optionalQueryId, readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/admin/departments?campusId=<id>&includeArchived=true — list (admin session required) */
export async function GET(request: NextRequest) {
  return academicRoute(request, (repo) => {
    const f = optionalQueryId(request, 'campusId')
    return repo.listDepartments(
      f === undefined ? undefined : parseId(f, 'campusId'),
      { includeArchived: optionalQueryFlag(request, 'includeArchived') }
    )
  })
}

/** POST /api/admin/departments — create (201) */
export async function POST(request: NextRequest) {
  return academicRoute(request, async (repo) => repo.createDepartment(await readJson(request)), 201)
}

export async function DELETE(request: NextRequest) {
  return academicMethodNotAllowed(
    request,
    'Deleting is not permitted. Archive the department instead.',
    'GET, POST'
  )
}
