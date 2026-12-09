import type { CatalogListOptions } from '../academic-structure'

export type { CatalogListOptions }

export type StudentSource = 'sis_batch' | 'single'

export interface StudentRecord {
  id: number
  campusId: number
  campusCode?: string
  campusName?: string
  /** SIS student id. Off-chain only; never written to a payment note or the chain. */
  studentId: string
  /** Optional minimal display name. Off-chain only. */
  name: string | null
  /** Created by mC Wallet on the student's first badge request (device-random secret, SHA-256). Badge Manager never generates it; it only links it. */
  studentHash: string | null
  walletAddress: string | null
  linkedAt: string | null
  source: StudentSource
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

export type ImportRowResult =
  | { index: number; studentId: string; status: 'created' | 'updated' | 'unchanged'; id: number }
  | { index: number; studentId: string; status: 'error'; error: string }

export interface ImportSummary {
  created: number
  updated: number
  unchanged: number
  error: number
}

export interface StudentImportResult {
  results: ImportRowResult[]
  summary: ImportSummary
}

export interface TreasurySeedRecord {
  id: number
  campusId: number
  studentRowId: number
  studentHash: string
  walletAddress: string
  amountMicroAlgos: number
  note: string
  queuedAt: string
  queuedBy: string | null
  payment: UnsignedSeedPayment
}

/** Unsigned payment description for a human to sign in their wallet. Never signed or sent here. */
export interface UnsignedSeedPayment {
  type: 'pay'
  from: string
  to: string
  amountMicroAlgos: number
  amountAlgo: number
  note: 'mcseed/1'
  network: string
  signed: false
  instruction: string
}

/**
 * Off-chain student records and Campus Treasury seed log.
 * There is no delete method. Archive / unarchive a student instead.
 */
export interface StudentStore {
  listStudents(campusId?: number, opts?: CatalogListOptions): Promise<StudentRecord[]>
  getStudent(id: number): Promise<StudentRecord>
  findStudentByCampusStudentId(campusId: number, studentId: string): Promise<StudentRecord | null>
  findActiveStudentByWallet(walletAddress: string, campusId?: number): Promise<StudentRecord | null>
  listActiveStudentsByWallet(walletAddress: string): Promise<StudentRecord[]>
  createStudent(input: unknown): Promise<StudentRecord>
  importStudents(campusId: number, rows: unknown[]): Promise<StudentImportResult>
  linkStudent(id: number, input: unknown): Promise<StudentRecord>
  archiveStudent(id: number): Promise<StudentRecord>
  unarchiveStudent(id: number): Promise<StudentRecord>

  listSeedQueue(campusId: number): Promise<StudentRecord[]>
  listSeedHistory(campusId: number): Promise<TreasurySeedRecord[]>
  queueSeed(
    campusId: number,
    studentId: number,
    input: { treasuryAddress: string; amountMicroAlgos: number; network: string; queuedBy?: string | null }
  ): Promise<TreasurySeedRecord>
}

export const STUDENT_IMPORT_ROW_CAP = 500
export const TREASURY_SEED_NOTE = 'mcseed/1' as const
export const DEFAULT_TREASURY_SEED_ALGO = 1.0
