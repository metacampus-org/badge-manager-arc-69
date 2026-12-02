/**
 * Unit checks for the academic CatalogStore (SQLite or Postgres adapter, factory,
 * archive rules, and DEMO_READ_ONLY exceptions). No HTTP server and no network.
 *
 *   node --import tsx scripts/admin/check-catalog-store.ts               (SQLite)
 *   TEST_DB=pglite node --import tsx scripts/admin/check-catalog-store.ts (embedded Postgres)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import {
  AcademicError,
  AcademicStructureRepo,
  ACADEMIC_SCHEMA_VERSION,
  ensureAcademicSchema,
} from '../../lib/academic-structure'
import { isBlockedInReadOnly } from '../../lib/demo-mode'
import { createCatalogStore, resetPostgresSqlDbForTests } from '../../lib/storage'
import { backendLabel, openTestDb, EXPECTED_SCHEMA_VERSION } from './test-db'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!cond) failures++
}

const work = mkdtempSync(join(tmpdir(), 'mc-catalog-'))

async function main() {
try {
  // ---------------------------------------------------------------------------
  // Fresh schema
  // ---------------------------------------------------------------------------
  console.log(`backend: ${backendLabel()}`)
  const t = await openTestDb(work)
  const version = await t.schemaVersion()
  ok(version === EXPECTED_SCHEMA_VERSION, `fresh DB schema version is ${EXPECTED_SCHEMA_VERSION}`, String(version))
  const cols = (table: string) => t.columns(table)
  ok((await cols('courses')).includes('archivedAt'), 'courses has archivedAt')
  ok((await cols('campuses')).includes('archivedAt') && (await cols('departments')).includes('archivedAt'), 'campuses and departments have archivedAt')
  const store = new AcademicStructureRepo(t.db)

  ok(!('deleteCourse' in store) && !('deleteCampus' in store) && !('deleteDepartment' in store), 'store has no delete methods')

  const campus = await store.createCampus({ name: 'North Campus', code: 'NTH', location: 'Springfield' })
  const other = await store.createCampus({ name: 'South Campus', code: 'STH' })
  const dept = await store.createDepartment({ campusId: campus.id, name: 'Computer Science', code: 'CS' })
  const math = await store.createDepartment({ campusId: campus.id, name: 'Mathematics', code: 'MATH' })
  const c101 = await store.createCourse({
    departmentId: dept.id,
    name: 'Intro to Programming',
    code: 'CS101',
    credits: 4,
  })
  const c201 = await store.createCourse({ departmentId: dept.id, name: 'Data Structures', code: 'CS201', credits: 3 })

  ok((await store.listCampuses()).length === 2, 'listCampuses returns both active campuses')
  ok((await store.listCourses(dept.id)).length === 2, 'listCourses returns both active courses')

  // Archive course: hidden by default, get still works, archived code can be reused
  const archived = await store.archiveCourse(c201.id)
  ok(typeof archived.archivedAt === 'string' && archived.archivedAt.length > 0, 'archiveCourse sets archivedAt')
  ok((await store.listCourses(dept.id)).every((c) => c.id !== c201.id), 'listCourses hides archived by default')
  ok((await store.listCourses(dept.id, { includeArchived: true })).some((c) => c.id === c201.id && c.archivedAt), 'includeArchived lists archived course')
  ok((await store.getCourse(c201.id)).archivedAt !== null, 'getCourse returns archived course')
  let reused: Awaited<ReturnType<typeof store.createCourse>> | null = null
  try {
    reused = await store.createCourse({ departmentId: dept.id, name: 'Dup', code: 'CS201' })
    ok(reused.code === 'CS201' && reused.archivedAt == null, 'archived course code can be reused on a new active course')
  } catch (e) {
    ok(false, 'creating a course with an archived code should succeed')
  }
  try {
    await store.unarchiveCourse(c201.id)
    ok(false, 'unarchive of a course whose code is now used should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'unarchive conflicts with the new active code → 409')
  }
  if (reused) await store.archiveCourse(reused.id)
  const restored = await store.unarchiveCourse(c201.id)
  ok(restored.archivedAt == null && (await store.listCourses(dept.id)).some((c) => c.id === c201.id), 'unarchiveCourse restores it after the reuse is archived')
  ok((await store.archiveCourse(c201.id)).archivedAt != null && (await store.archiveCourse(c201.id)).archivedAt != null, 'archiveCourse is idempotent')
  await store.unarchiveCourse(c201.id)

  // Counts ignore archived children
  await store.archiveCourse(c201.id)
  const deptAfter = await store.getDepartment(dept.id)
  ok(deptAfter.courseCount === 1, 'department courseCount ignores archived courses', String(deptAfter.courseCount))
  await store.unarchiveCourse(c201.id)

  // Cascade archive of a campus
  const southDept = await store.createDepartment({ campusId: other.id, name: 'Computer Science', code: 'CS' })
  const southCourse = await store.createCourse({ departmentId: southDept.id, name: 'Intro', code: 'CS101' })
  const archivedCampus = await store.archiveCampus(other.id)
  ok(archivedCampus.archivedAt != null, 'archiveCampus sets archivedAt')
  ok((await store.listCampuses()).every((c) => c.id !== other.id), 'listCampuses hides archived campus')
  ok((await store.getDepartment(southDept.id)).archivedAt != null && (await store.getCourse(southCourse.id)).archivedAt != null, 'archiveCampus cascades to departments and courses')
  try {
    await store.createDepartment({ campusId: other.id, name: 'New', code: 'ND' })
    ok(false, 'createDepartment on archived campus should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'cannot add a department to an archived campus → 409')
  }
  try {
    await store.unarchiveDepartment(southDept.id)
    ok(false, 'unarchiveDepartment under archived campus should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'cannot unarchive a department while its campus is archived → 409')
  }
  await store.unarchiveCampus(other.id)
  ok((await store.getCampus(other.id)).archivedAt == null, 'unarchiveCampus restores the campus')
  ok((await store.getDepartment(southDept.id)).archivedAt != null, 'unarchiveCampus does not unarchive children')
  await store.unarchiveDepartment(southDept.id)
  ok((await store.getCourse(southCourse.id)).archivedAt != null, 'unarchiveDepartment does not unarchive courses')
  await store.unarchiveCourse(southCourse.id)

  try {
    await store.unarchiveCourse(c101.id)
    // already active — idempotent
    ok((await store.getCourse(c101.id)).archivedAt == null, 'unarchiveCourse on an active course is idempotent')
  } catch (e) {
    ok(false, 'unarchive of an active course should not throw')
  }

  // Parent must be active to add a course
  await store.archiveDepartment(math.id)
  try {
    await store.createCourse({ departmentId: math.id, name: 'Calc', code: 'MATH101' })
    ok(false, 'createCourse on archived department should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'cannot add a course to an archived department → 409')
  }
  await store.unarchiveDepartment(math.id)

  // PATCH on archived records is 409 until unarchived
  await store.archiveCourse(c101.id)
  try {
    await store.updateCourse(c101.id, { name: 'Renamed' })
    ok(false, 'updateCourse on an archived course should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'PATCH archived course → 409')
  }
  await store.unarchiveCourse(c101.id)
  ok((await store.updateCourse(c101.id, { name: 'Intro to Programming' })).name === 'Intro to Programming', 'PATCH after unarchive succeeds')
  await store.archiveCampus(other.id)
  try {
    await store.updateCampus(other.id, { location: 'Elsewhere' })
    ok(false, 'updateCampus on an archived campus should throw')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'PATCH archived campus → 409')
  }
  await store.unarchiveCampus(other.id)

  // Case-insensitive active-row uniques (SQLite COLLATE NOCASE; Postgres lower() index)
  try {
    await store.createCampus({ name: 'north campus', code: 'XYZ' })
    ok(false, 'a campus name differing only in case should conflict')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409 && e.message === 'A campus with that name or code already exists', 'campus name unique ignores case → 409 with the same message')
  }
  try {
    await store.createCourse({ departmentId: dept.id, name: 'Other', code: 'cs101' })
    ok(false, 'a course code differing only in case should conflict')
  } catch (e) {
    ok(e instanceof AcademicError && e.status === 409, 'course code unique ignores case → 409')
  }
  const sorted = (await store.listCampuses()).map((c) => c.name)
  ok(sorted.join('|') === 'North Campus|South Campus', 'campuses sort by name, case-insensitively', sorted.join('|'))
  ok(typeof (await store.getCampus(campus.id)).departmentCount === 'number', 'departmentCount is a number on this backend')

  await t.close()

  // ---------------------------------------------------------------------------
  // Migration from user_version 1 (tables exist, no archivedAt) — SQLite only;
  // Postgres has no older schema (see lib/storage/postgres-schema.ts).
  // ---------------------------------------------------------------------------
  if (t.backend === 'sqlite') {
  const v1Path = join(work, 'v1.db')
  const v1 = new Database(v1Path)
  v1.exec(`
    CREATE TABLE campuses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT NOT NULL,
      location TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      campusId INTEGER NOT NULL REFERENCES campuses(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      code TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE courses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      departmentId INTEGER NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      code TEXT NOT NULL,
      credits INTEGER,
      description TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    INSERT INTO campuses (id, name, code, location, createdAt, updatedAt)
      VALUES (1, 'Legacy Campus', 'LEG', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `)
  v1.pragma('user_version = 1')
  ensureAcademicSchema(v1)
  const v1Version = Number(v1.pragma('user_version', { simple: true }))
  ok(v1Version === ACADEMIC_SCHEMA_VERSION, 'v1 database migrates to current schema version', String(v1Version))
  const v1Cols = (v1.prepare('PRAGMA table_info(campuses)').all() as Array<{ name: string }>).map((c) => c.name)
  ok(v1Cols.includes('archivedAt'), 'migration adds archivedAt to existing campuses table')
  const legacy = v1.prepare('SELECT * FROM campuses WHERE id = 1').get() as { name: string; archivedAt: string | null }
  ok(legacy.name === 'Legacy Campus' && legacy.archivedAt == null, 'existing campus row survives migration with archivedAt null')
  v1.close()
  const v1Again = new Database(v1Path)
  ensureAcademicSchema(v1Again)
  ok(Number(v1Again.pragma('user_version', { simple: true })) === ACADEMIC_SCHEMA_VERSION, 'ensureAcademicSchema is idempotent on a migrated database')
  v1Again.close()
  }

  // ---------------------------------------------------------------------------
  // Factory: DATABASE_URL selects the Postgres adapter. Construction is lazy and
  // never connects (placeholder documentation address; no query is made).
  // ---------------------------------------------------------------------------
  resetPostgresSqlDbForTests()
  const pgStore = createCatalogStore({ databaseUrl: 'postgres://user:password@192.0.2.10/db?sslmode=require' })
  ok(pgStore instanceof AcademicStructureRepo && typeof pgStore.listCampuses === 'function', 'DATABASE_URL selects the Postgres adapter (constructed lazily, no connection)')
  resetPostgresSqlDbForTests()
  const sqliteStore = createCatalogStore({ dbPath: join(work, 'factory.db'), databaseUrl: null })
  ok((await sqliteStore.listCampuses()).length === 0, 'databaseUrl: null forces the SQLite adapter')
  await sqliteStore.createCampus({ name: 'Factory Campus', code: 'FAC' })
  ok((await sqliteStore.listCampuses()).length === 1, 'SQLite adapter from the factory can write')

  // ---------------------------------------------------------------------------
  // DEMO_READ_ONLY exceptions
  // ---------------------------------------------------------------------------
  ok(!isBlockedInReadOnly('/api/admin/campuses', 'POST'), 'POST /api/admin/campuses is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/admin/campuses/1', 'PATCH'), 'PATCH /api/admin/campuses/1 is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/admin/departments', 'POST'), 'POST /api/admin/departments is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/admin/courses/1/archive', 'POST'), 'POST /api/admin/courses/1/archive is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/admin/courses/1/unarchive', 'POST'), 'POST /api/admin/courses/1/unarchive is not blocked in read-only')
  ok(isBlockedInReadOnly('/api/admin/badge-requests/chain', 'POST'), 'POST /api/admin/badge-requests/chain stays blocked')
  ok(isBlockedInReadOnly('/api/blockchain/mint-badge', 'POST'), 'POST /api/blockchain/mint-badge stays blocked')
  ok(isBlockedInReadOnly('/api/storage/save', 'POST'), 'POST /api/storage/save stays blocked')
  ok(!isBlockedInReadOnly('/api/storage/save', 'GET'), 'GET routes are never blocked')
  ok(!isBlockedInReadOnly('/api/auth/challenge', 'POST'), 'POST /api/auth/challenge stays open')
  ok(!isBlockedInReadOnly('/api/university-signup', 'POST'), 'POST /api/university-signup stays open')
  ok(!isBlockedInReadOnly('/api/students', 'POST'), 'POST /api/students is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/students/import', 'POST'), 'POST /api/students/import is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/students/1/link', 'POST'), 'POST /api/students/1/link is not blocked in read-only')
  ok(!isBlockedInReadOnly('/api/treasury/seeds', 'POST'), 'POST /api/treasury/seeds is not blocked in read-only')
} finally {
  rmSync(work, { recursive: true, force: true })
}
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  })
