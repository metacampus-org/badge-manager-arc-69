/**
 * Server-only: server-side record of Treasury-only logins (L2).
 *
 * The mc_treasury_login cookie carries a loginId. Each issued login is a row in
 * treasury_login_sessions; every request needs that row to exist, not be ended by logout, and not be
 * expired, so a copied cookie fails after logout. Each campus has a leftGen in
 * treasury_login_campus_left that goes up whenever its login membership may change (Treasury change,
 * archive, unarchive). A login records each campus's leftGen when it is issued; a campus is in the
 * login's scope only while its leftGen is unchanged, so a campus that left and came back (Treasury
 * A to B to A, or archived then unarchived) does not rejoin an old login.
 */
import type { SqlDb } from './storage/sql-db'
import { getTreasuryAuthDb } from './storage'

export class TreasuryLoginSessionRepo {
  constructor(private readonly d: SqlDb) {}

  /**
   * Record a new login with each campus's current leftGen. All statements run in one transaction;
   * pass the database handle of an open transaction to join it (pollTreasuryLogin collects the
   * challenge and creates the login together).
   */
  async create(loginId: string, treasury: string, expiresAtSec: number, nowMs = Date.now(), db: SqlDb = this.d): Promise<void> {
    return db.transaction(() => this.inTransaction(db, loginId, treasury, expiresAtSec, nowMs))
  }

  private async inTransaction(db: SqlDb, loginId: string, treasury: string, expiresAtSec: number, nowMs: number): Promise<void> {
    await db.run(
      'INSERT INTO treasury_login_sessions ("loginId", treasury, "createdAt", "expiresAt", "endedAt") VALUES (?, ?, ?, ?, NULL)',
      [loginId, treasury, new Date(nowMs).toISOString(), new Date(expiresAtSec * 1000).toISOString()]
    )
    const campuses = await db.all<{ id: number }>('SELECT id FROM campuses')
    for (const c of campuses) {
      await db.run(
        'INSERT INTO treasury_login_campus_snapshot ("loginId", "campusId", "leftGen") VALUES (?, ?, COALESCE((SELECT "leftGen" FROM treasury_login_campus_left WHERE "campusId" = ?), 0))',
        [loginId, c.id, c.id]
      )
    }
    await db.run('DELETE FROM treasury_login_sessions WHERE "expiresAt" < ?', [new Date(nowMs - 24 * 3600 * 1000).toISOString()])
    await db.run('DELETE FROM treasury_login_campus_snapshot WHERE "loginId" NOT IN (SELECT "loginId" FROM treasury_login_sessions)')
  }

  /** True while the login exists, was not ended by logout, and has not expired. */
  async isActive(loginId: string, treasury: string, nowMs = Date.now()): Promise<boolean> {
    const row = await this.d.get<{ treasury: string; expiresAt: string; endedAt: string | null }>(
      'SELECT treasury, "expiresAt", "endedAt" FROM treasury_login_sessions WHERE "loginId" = ?',
      [loginId]
    )
    if (!row || row.endedAt || row.treasury !== treasury) return false
    return Date.parse(row.expiresAt) > nowMs
  }

  /** Campus ids whose leftGen is still what it was when this login was issued. */
  async unchangedCampuses(loginId: string): Promise<Set<number>> {
    const rows = await this.d.all<{ campusId: number }>(
      'SELECT s."campusId" AS "campusId" FROM treasury_login_campus_snapshot s WHERE s."loginId" = ? AND s."leftGen" = COALESCE((SELECT "leftGen" FROM treasury_login_campus_left WHERE "campusId" = s."campusId"), 0)',
      [loginId]
    )
    return new Set(rows.map((r) => Number(r.campusId)))
  }

  /** End one login (logout). */
  async end(loginId: string, nowMs = Date.now()): Promise<void> {
    await this.d.run('UPDATE treasury_login_sessions SET "endedAt" = ? WHERE "loginId" = ? AND "endedAt" IS NULL', [new Date(nowMs).toISOString(), loginId])
  }
}

export async function getTreasuryLoginSessionRepo(): Promise<TreasuryLoginSessionRepo> {
  return new TreasuryLoginSessionRepo(await getTreasuryAuthDb())
}
