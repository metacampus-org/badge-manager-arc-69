import { NextRequest } from 'next/server'
import { academicMethodNotAllowed, academicRoute, optionalQueryFlag, readJson } from '@/lib/academic-api'
import { describeCampusTreasury } from '@/lib/treasury'
import { isDemoReadOnly } from '@/lib/demo-mode'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/admin/campuses — list (admin session required). ?includeArchived=true includes archived.
 * Each row carries `treasury`: the resolved Treasury address and its source, or the not-configured message.
 */
export async function GET(request: NextRequest) {
  return academicRoute(request, async (repo) => {
    const campuses = await repo.listCampuses({ includeArchived: optionalQueryFlag(request, 'includeArchived') })
    const treasuryReadOnly = isDemoReadOnly()
    return campuses.map((c) => ({ ...c, treasury: describeCampusTreasury(c), treasuryReadOnly }))
  })
}

/** POST /api/admin/campuses — create (201) */
export async function POST(request: NextRequest) {
  return academicRoute(request, async (repo) => repo.createCampus(await readJson(request)), 201)
}

export async function DELETE(request: NextRequest) {
  return academicMethodNotAllowed(
    request,
    'Deleting is not permitted. Archive the campus instead.',
    'GET, POST'
  )
}
