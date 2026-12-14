/**
 * Campus Treasury copy shared by the API routes and the client pages. No imports, so client
 * components can use it without pulling in algosdk or the storage layer.
 */

/** Shown wherever a campus has no Treasury address (API error text and UI). */
export const TREASURY_NOT_CONFIGURED_MESSAGE = 'Treasury not configured — super admin can set it in Campuses'

/** Where a campus Treasury address came from: the campus row, the per-campus env map, or the single env default. */
export type TreasurySource = 'campus' | 'env-map' | 'env-default'

export const TREASURY_SOURCE_LABEL: Record<TreasurySource, string> = {
  campus: 'Set in Campuses',
  'env-map': 'Env fallback (CAMPUS_TREASURY_ADDRESSES)',
  'env-default': 'Env fallback (NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS)',
}
