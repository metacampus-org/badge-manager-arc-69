import Database from 'better-sqlite3';
import { defaultSqlitePath } from './sqlite-path';
import path from 'path';
import fs from 'fs';
import { UniversityRecordsRepo, ensureUniversitySqliteSchema } from './university-records';
import { ensureAcademicSchema, AcademicStructureRepo } from './academic-structure';
import { StudentRecordsRepo } from './student-records';
import { BadgeIssuanceRepo } from './badge-issuance';
import { BadgeRequestRepo } from './badge-requests';
import { TreasuryAuthSessionRepo } from './treasury-auth-store';

export type { Course, TranscriptRecord, UniversitySignupRecord } from './university-records';

/**
 * SQLite service for managing transcripts and university signups
 */
export class SQLiteService {
  private db: Database.Database;
  private dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath = dbPath || defaultSqlitePath();
    this.initializeDatabase();
  }

  /**
   * Initialize database with tables and indexes
   */
  private initializeDatabase(): void {
    // Ensure data directory exists
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Open database connection
    this.db = new Database(this.dbPath);
    
    // Enable foreign keys and WAL mode for better performance
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('journal_mode = WAL');
    
    // Sign-up and transcript tables, their older-schema migrations and indexes
    ensureUniversitySqliteSchema(this.db);

    // Campuses / departments / courses (idempotent, versioned via PRAGMA user_version)
    ensureAcademicSchema(this.db);
  }

  /**
   * Campus, department and course management (University Admin).
   */
  getAcademicRepo(): AcademicStructureRepo {
    return new AcademicStructureRepo(this.db);
  }

  getStudentRepo(): StudentRecordsRepo {
    return new StudentRecordsRepo(this.db);
  }

  getBadgeIssuanceRepo(): BadgeIssuanceRepo {
    return new BadgeIssuanceRepo(this.db);
  }

  getBadgeRequestRepo(): BadgeRequestRepo {
    return new BadgeRequestRepo(this.db);
  }

  /** Pending campus Treasury sign-ins (shared with every instance through the database). */
  /** The open better-sqlite3 handle (server-side Treasury login sessions use it). */
  get database(): Database.Database {
    return this.db;
  }

  getTreasuryAuthRepo(): TreasuryAuthSessionRepo {
    return new TreasuryAuthSessionRepo(this.db);
  }

  /** University sign-ups and transcripts (async; the same repo runs on Postgres when DATABASE_URL is set). */
  getUniversityRepo(): UniversityRecordsRepo {
    return new UniversityRecordsRepo(this.db);
  }

  /**
   * Close database connection
   */
  close(): void {
    if (this.db) {
      this.db.close();
    }
  }
}

// Export singleton instance
let sqliteService: SQLiteService | null = null;

export function getSQLiteService(dbPath?: string): SQLiteService {
  if (!sqliteService) {
    sqliteService = new SQLiteService(dbPath);
  }
  return sqliteService;
}

// Export for testing
export { SQLiteService as SQLiteServiceClass };