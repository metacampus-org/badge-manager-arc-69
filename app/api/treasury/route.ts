import { NextRequest } from 'next/server'
import { optionalQueryId } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentRoute } from '@/lib/student-api'
import { campusInScope, campusScopeOf } from '@/lib/admin-campus-scope'
import { getCatalogStore } from '@/lib/storage'
import { describeCampusTreasury, readTreasuryBalances, treasurySeedMicroAlgos } from '@/lib/treasury'
import { DEFAULT_TREASURY_SEED_ALGO } from '@/lib/storage/student-types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/treasury?campusId= — read-only Campus Treasury portal payload:
 * ALGO and mC Token balances, seed queue (linked students not yet seeded),
 * and off-chain seed history. Does not sign or send.
 */
export async function GET(request: NextRequest) {
  return studentRoute(request, async (store, session) => {
    const rawCampus = optionalQueryId(request, 'campusId')
    const catalog = getCatalogStore()
    const scope = campusScopeOf(session)

    const campuses = (await catalog.listCampuses()).filter((c) => campusInScope(scope, c))
    if (campuses.length === 0) {
      throw new AcademicError(403, 'You do not have access to this campus.')
    }

    const campus = rawCampus
      ? await catalog.getCampus(parseId(rawCampus, 'campusId'))
      : campuses[0]
    await assertCampusIdAccess(session, campus.id)

    const treasury = describeCampusTreasury(campus)
    const balances = await readTreasuryBalances(treasury.address)
    const seedQueue = await store.listSeedQueue(campus.id)
    const seedHistory = await store.listSeedHistory(campus.id)
    const amountMicroAlgos = treasurySeedMicroAlgos()

    return {
      campus: { id: campus.id, name: campus.name, code: campus.code },
      campuses: campuses.map((c) => ({ id: c.id, name: c.name, code: c.code })),
      balances,
      // Where the address came from ('campus' | 'env-map' | 'env-default'), or the not-configured message.
      treasurySource: treasury.source,
      treasuryMessage: treasury.message,
      seedAmountAlgo: amountMicroAlgos / 1_000_000,
      seedAmountMicroAlgos: amountMicroAlgos,
      seedNote: 'mcseed/1',
      defaultSeedAlgo: DEFAULT_TREASURY_SEED_ALGO,
      seedQueue,
      seedHistory,
    }
  })
}
