/**
 * Server-only: the pending campus Treasury sign-in sessions (treasury-auth-protocol-v1), kept in the
 * database so a challenge started on one serverless instance can be completed by a callback and a
 * status poll on another. Same SqlDb abstraction as the other stores (SQLite and Postgres).
 *
 * Table treasury_auth_sessions: sid (PK, 32 lowercase hex), nonce (48 lowercase hex), campusId,
 * treasury, origin, adminTokenHash (SHA-256 of the Google admin session token, truncated), status
 * (pending | verified | collected), expiresAt and createdAt (ISO-8601 UTC text, which sorts correctly).
 *
 * purpose is 'step-up' (a Google admin proves the campus Treasury for Approve and Record seal) or
 * 'login' (a Treasury-only login scoped to that campus, no Google session); failure says why a login
 * was refused (the row then ends as collected, so it cannot be used again).
 *
 * Status moves only forward, each step one conditional UPDATE whose row count says who won:
 *   pending → verified   (callback; only while not expired)
 *   verified → collected (status poll; the one that gets the cookie)
 * so of N concurrent identical callbacks exactly one wins, and of N polls exactly one collects.
 */
import type Database from 'better-sqlite3'
import { toSqlDb, type SqlDb } from './storage/sql-db'

export type TreasuryAuthSessionStatus = 'pending' | 'verified' | 'collected'

export type TreasuryAuthPurpose = 'step-up' | 'login'

/** Why a login sign-in was refused: the signer is the Treasury of no campus, or of another campus than the one picked. */
export type TreasuryLoginFailure = 'no-campus' | 'other-campus'

export interface TreasuryAuthSessionRow {
  sid: string
  nonce: string
  campusId: number
  treasury: string
  origin: string
  adminTokenHash: string
  status: TreasuryAuthSessionStatus
  expiresAt: string
  createdAt: string
  /** 'step-up' (default) or 'login'. */
  purpose: TreasuryAuthPurpose
  /** Set only on a refused login. */
  failure: TreasuryLoginFailure | null
}

/** Verified sessions stay collectable this long after expiry; rows older than that are deleted. */
export const TREASURY_AUTH_PRUNE_GRACE_MS = 60_000

export class TreasuryAuthSessionRepo {
  private db: SqlDb

  constructor(db: SqlDb | Database.Database) {
    this.db = toSqlDb(db)
  }

  async create(row: Omit<TreasuryAuthSessionRow, 'status' | 'purpose' | 'failure'> & { purpose?: TreasuryAuthPurpose }): Promise<void> {
    await this.db.run(
      'INSERT INTO treasury_auth_sessions (sid, nonce, campusId, treasury, origin, adminTokenHash, status, expiresAt, createdAt, purpose) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [row.sid, row.nonce, row.campusId, row.treasury, row.origin, row.adminTokenHash, 'pending', row.expiresAt, row.createdAt, row.purpose ?? 'step-up']
    )
  }

  async get(sid: string): Promise<TreasuryAuthSessionRow | null> {
    const row = await this.db.get<TreasuryAuthSessionRow>('SELECT * FROM treasury_auth_sessions WHERE sid = ?', [sid])
    if (!row) return null
    return { ...row, purpose: row.purpose === 'login' ? 'login' : 'step-up', failure: (row.failure as TreasuryLoginFailure | null) ?? null }
  }

  /**
   * A refused login: pending or verified → collected with the reason, in one conditional UPDATE, so
   * the sid cannot be used again and the browser that started it can show why. True if it changed.
   */
  async markFailed(sid: string, failure: TreasuryLoginFailure): Promise<boolean> {
    const r = await this.db.run(
      "UPDATE treasury_auth_sessions SET status = 'collected', failure = ? WHERE sid = ? AND purpose = 'login' AND status IN ('pending', 'verified')",
      [failure, sid]
    )
    return r.changes === 1
  }

  /** pending → verified while not expired. True only for the one caller that made the change. */
  async markVerified(sid: string, nowIso: string): Promise<boolean> {
    const r = await this.db.run(
      "UPDATE treasury_auth_sessions SET status = 'verified' WHERE sid = ? AND status = 'pending' AND expiresAt > ?",
      [sid, nowIso]
    )
    return r.changes === 1
  }

  /**
   * Login rows: pending → verified, recording the verified signer as the row's treasury (the picked
   * campus is only the entry point, so its Treasury may differ from the signer). True if it changed.
   */
  async markLoginVerified(sid: string, signer: string, nowIso: string): Promise<boolean> {
    const r = await this.db.run(
      "UPDATE treasury_auth_sessions SET status = 'verified', treasury = ? WHERE sid = ? AND purpose = 'login' AND status = 'pending' AND expiresAt > ?",
      [signer, sid, nowIso]
    )
    return r.changes === 1
  }

  /** verified → collected (cookie handed out). True only for the one caller that made the change. */
  async markCollected(sid: string): Promise<boolean> {
    const r = await this.db.run("UPDATE treasury_auth_sessions SET status = 'collected' WHERE sid = ? AND status = 'verified'", [sid])
    return r.changes === 1
  }

  /** Delete rows whose expiry is older than the grace period. Returns the number deleted. */
  async prune(nowMs: number = Date.now()): Promise<number> {
    const cutoff = new Date(nowMs - TREASURY_AUTH_PRUNE_GRACE_MS).toISOString()
    const r = await this.db.run('DELETE FROM treasury_auth_sessions WHERE expiresAt < ?', [cutoff])
    return r.changes
  }
}
