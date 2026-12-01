import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { getCatalogStore } from '@/lib/storage'
import { treasuryAddressForCampus, treasurySeedMicroAlgos } from '@/lib/treasury'
import { getConfiguredNetwork } from '@/lib/algorand-network'
import { TREASURY_SEED_NOTE } from '@/lib/storage/student-types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/treasury/seeds — queue an unsigned seed payment for a linked student.
 * Body: { campusId, studentId }. Amount comes from TREASURY_SEED_ALGO only. Does not sign or send. One seed per student hash per campus.
 * Payment note is always `mcseed/1` (no PII).
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (store, session) => {
    const body = await readJson(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AcademicError(400, 'Request body must be a JSON object')
    }
    const obj = body as Record<string, unknown>
    const campusId = parseId(obj.campusId, 'campusId')
    const studentId = parseId(obj.studentId, 'studentId')
    await assertCampusIdAccess(session, campusId, 'write access')
    const campus = await getCatalogStore().getCampus(campusId)
    const treasuryAddress = treasuryAddressForCampus(campus)
    if (!treasuryAddress) {
      throw new AcademicError(
        409,
        'Campus Treasury address is not configured. Set CAMPUS_TREASURY_ADDRESSES or NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS.'
      )
    }
    // The seed amount is server-configured only (TREASURY_SEED_ALGO, default 1.0, cap 100).
    // Any client-supplied amount is ignored.
    const amountMicroAlgos = treasurySeedMicroAlgos()
    const record = await store.queueSeed(campusId, studentId, {
      treasuryAddress,
      amountMicroAlgos,
      network: getConfiguredNetwork() || 'testnet',
      queuedBy: session.email,
    })
    if (record.note !== TREASURY_SEED_NOTE) {
      throw new AcademicError(500, 'Seed payment note was not mcseed/1')
    }
    return record
  }, 201)
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Treasury seeds cannot be deleted.', 'POST')
}
