import { NextRequest, NextResponse } from 'next/server'
import { academicMethodNotAllowed, academicRoute, readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { CAMPUS_TREASURY_SUPER_ADMIN_ONLY } from '@/lib/admin-campus-scope'
import { getConfiguredNetwork } from '@/lib/algorand-network'
import { assertNotMainnet } from '@/lib/issuance-network'
import { describeCampusTreasury } from '@/lib/treasury'
import { DEMO_READ_ONLY_MESSAGE, isDemoReadOnly } from '@/lib/demo-mode'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/**
 * GET /api/admin/campuses/:id/treasury — the campus Treasury address, where it came from
 * (campus row, then CAMPUS_TREASURY_ADDRESSES, then NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS), the
 * audit history, and whether this session may change it. Any admin with access to the campus
 * may read it; university admins see it read-only.
 */
export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return academicRoute(request, async (repo, session) => {
    const campus = await repo.getCampus(parseId(id))
    return {
      campusId: campus.id,
      storedAddress: campus.treasuryAddress ?? null,
      ...describeCampusTreasury(campus),
      canEdit: session.isSuperAdmin === true && !isDemoReadOnly(),
      readOnly: isDemoReadOnly(),
      network: getConfiguredNetwork() || 'testnet',
      history: await repo.listCampusTreasuryHistory(campus.id),
    }
  })
}

/**
 * PUT /api/admin/campuses/:id/treasury — super admin only. Body: { treasuryAddress }.
 * 401 without an admin session, 403 for a university admin, 400 for an invalid address,
 * 409 on MainNet or an archived campus. Each set or change writes one audit row (old and new
 * address, actor). Stores the address only; the app never signs, holds keys or submits.
 * DEMO_READ_ONLY=true → 503 (middleware blocks it too; this guard keeps it blocked on its own).
 */
export async function PUT(request: NextRequest, { params }: Ctx) {
  if (isDemoReadOnly()) {
    return NextResponse.json(
      { success: false, readOnly: true, error: DEMO_READ_ONLY_MESSAGE },
      { status: 503, headers: { 'Retry-After': '86400' } }
    )
  }
  const { id } = await params
  return academicRoute(request, async (repo, session) => {
    if (session.isSuperAdmin !== true) throw new AcademicError(403, CAMPUS_TREASURY_SUPER_ADMIN_ONLY)
    const network = getConfiguredNetwork() || 'testnet'
    assertNotMainnet(network)
    const result = await repo.setCampusTreasury(parseId(id), await readJson(request), session.email || null, network)
    return { ...result, treasury: describeCampusTreasury(result.campus) }
  })
}

export const PATCH = PUT

export async function DELETE(request: NextRequest) {
  return academicMethodNotAllowed(
    request,
    'Deleting is not permitted. A super admin can set a new Treasury address instead.',
    'GET, PUT, PATCH'
  )
}
