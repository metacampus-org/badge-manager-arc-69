import { NextResponse } from 'next/server'
import { getCatalogStore } from '@/lib/storage'
import { treasuryAddressForCampus } from '@/lib/treasury'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/auth/treasury/campuses — public list for the campus picker on the Treasury sign-in page:
 * active campuses that have a Treasury configured, as { id, name, code }. No addresses, no counts.
 * Picking a campus only chooses the entry point for the deep link; the login is granted when the
 * signer is the Treasury of at least one active campus, and covers every such campus
 * (treasury-auth-protocol-v1 section 7).
 */
export async function GET() {
  try {
    const campuses = await getCatalogStore().listCampuses()
    const data = campuses
      .filter((c) => !c.archivedAt && treasuryAddressForCampus(c))
      .map((c) => ({ id: c.id, name: c.name, code: c.code }))
    return NextResponse.json({ success: true, data }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    console.error('treasury campuses error:', error)
    return NextResponse.json({ success: false, error: 'Could not load campuses' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }
}
