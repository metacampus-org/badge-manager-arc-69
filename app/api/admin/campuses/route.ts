import { NextRequest } from 'next/server'
import { academicMethodNotAllowed, academicRoute, optionalQueryFlag, readJson } from '@/lib/academic-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/admin/campuses — list (admin session required). ?includeArchived=true includes archived. */
export async function GET(request: NextRequest) {
  return academicRoute(request, (repo) => {
    return repo.listCampuses({ includeArchived: optionalQueryFlag(request, 'includeArchived') })
  })
}

/** POST /api/admin/campuses — create (201) */
export async function POST(request: NextRequest) {
  return academicRoute(request, async (repo) => repo.createCampus(await readJson(request)), 201)
}

export async function DELETE(request: NextRequest) {
  return academicMethodNotAllowed(
    request,
    'Campuses cannot be deleted; archive them instead.',
    'GET, POST'
  )
}
