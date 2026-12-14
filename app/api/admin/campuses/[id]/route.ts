import { NextRequest } from 'next/server'
import { academicMethodNotAllowed, academicRoute, readJson } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'
import { describeCampusTreasury } from '@/lib/treasury'
import { isDemoReadOnly } from '@/lib/demo-mode'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/** GET /api/admin/campuses/:id (includes archived campuses) */
export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return academicRoute(request, async (repo) => {
    const campus = await repo.getCampus(parseId(id))
    return { ...campus, treasury: describeCampusTreasury(campus), treasuryReadOnly: isDemoReadOnly() }
  })
}

/** PATCH /api/admin/campuses/:id — partial update (name, code, location). The Treasury address has its own route: ./treasury */
export async function PATCH(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return academicRoute(request, async (repo) => repo.updateCampus(parseId(id), await readJson(request)))
}

export const PUT = PATCH

export async function DELETE(request: NextRequest) {
  return academicMethodNotAllowed(
    request,
    'Deleting is not permitted. Archive the campus instead.',
    'GET, PATCH, PUT'
  )
}
