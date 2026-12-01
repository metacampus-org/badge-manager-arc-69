/**
 * Optional anti-spam filter for the badge request queue.
 * Off unless STUDENT_ID_VERIFY=true. When on, requests whose sender wallet
 * is not linked to an active (non-archived) student are hidden. Filter only:
 * nothing is written on chain and issued badges are not changed.
 */

import type { StudentStore } from '@/lib/storage/student-types'

export function isStudentIdVerifyEnabled(): boolean {
  return (process.env.STUDENT_ID_VERIFY || '').trim().toLowerCase() === 'true'
}

export function walletLinkedToActiveStudent(store: StudentStore, wallet: string | undefined | null): boolean {
  if (!wallet || typeof wallet !== 'string') return false
  return store.findActiveStudentByWallet(wallet.trim()) != null
}
