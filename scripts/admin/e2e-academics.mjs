#!/usr/bin/env node
/**
 * End-to-end test for University Admin campus / department / course management.
 *
 * Starts `next start` itself (run `npm run build` first) against a COPY of an
 * old-schema SQLite database, then checks:
 *   - migration: the copy gains campuses/departments/courses/students and
 *     archivedAt, badge_requests, badge_issuances, campus Treasury address + history (user_version 9); existing transcripts / university_signups survive
 *   - the 401 guard on /api/admin/* (no session, bad signature, expired token)
 *   - CRUD + archive/unarchive, filters, includeArchived, and DELETE → 405
 *   - student import/create/link, treasury seed queue, campus-scoped 403s
 *   - campus Treasury address route: 401 without a session, 403 for a university admin,
 *     super admin sets it (audit row), university admin reads it (no algod call is made)
 *   - catalog and student writes still work when DEMO_READ_ONLY=true; badge request writes and the legacy mint route stay blocked
 *   - idempotence: a second server start on the migrated copy keeps the data
 *
 *   npm run build
 *   OLD_DB=/path/to/old.db node scripts/admin/e2e-academics.mjs
 *
 * OLD_DB is optional; without it an eaad502a-era database with one transcript
 * and one signup row is generated. The OLD_DB file itself is never modified.
 * Uses a random AUTH_SESSION_SECRET and signs admin tokens the same way
 * the Next.js admin routes do (HMAC-SHA256 over `mc-admin-session-v1.${payload}`).
 */
import { spawn } from "node:child_process"
import { createHash, createHmac, randomBytes } from "node:crypto"
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import algosdk from "algosdk"

const require = createRequire(import.meta.url)
const Database = require("better-sqlite3")
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..")
const PORT = Number(process.env.PORT || 3237)
const BASE = `http://127.0.0.1:${PORT}`
// The Treasury QR callback origin (MC_MANAGER_CALLBACK_BASE_URL). next start is production, so it must be https;
// the test posts the callback to BASE itself, so this origin is never contacted (TEST-NET-1 address).
const CALLBACK_ORIGIN = "https://192.0.2.10:8443"
const SECRET = randomBytes(24).toString("hex")

let failures = 0
const ok = (cond, label, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`)
  if (!cond) failures++
}

// ---------------------------------------------------------------------------
// Old-schema database copy
// ---------------------------------------------------------------------------
const work = mkdtempSync(path.join(tmpdir(), "mc-academics-"))
const dbCopy = path.join(work, "metacampus.db")
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex")
let source = process.env.OLD_DB
let sourceHash = null
if (source) {
  if (!existsSync(source)) throw new Error(`OLD_DB not found: ${source}`)
  sourceHash = sha(source)
  copyFileSync(source, dbCopy)
} else {
  source = "(generated eaad502a schema)"
  const db = new Database(dbCopy)
  db.exec(`
    CREATE TABLE transcripts (id INTEGER PRIMARY KEY AUTOINCREMENT, studentAddress TEXT UNIQUE NOT NULL,
      universityAddress TEXT NOT NULL, courses TEXT NOT NULL, hash TEXT NOT NULL, ipfs_cid TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE university_signups (id INTEGER PRIMARY KEY AUTOINCREMENT, walletAddress TEXT,
      institutionName TEXT NOT NULL, contactName TEXT, contactTitle TEXT, contactEmail TEXT NOT NULL,
      contactPhone TEXT, institutionWebsite TEXT NOT NULL, verificationDocuments TEXT,
      status TEXT NOT NULL DEFAULT 'pending', submittedAt TEXT NOT NULL, reviewedAt TEXT,
      reviewedBy TEXT, rejectionReason TEXT);
    INSERT INTO transcripts VALUES (1,'STUDENTTEST','UNITEST','[]','h1',NULL,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
    INSERT INTO university_signups (institutionName, contactEmail, institutionWebsite, submittedAt)
      VALUES ('Example University','admin@example.edu','https://example.edu','2026-01-01T00:00:00.000Z');
  `)
  db.close()
}
const snapshot = (p) => {
  const db = new Database(p, { readonly: true })
  const out = {
    tables: db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    version: db.pragma("user_version", { simple: true }),
    transcripts: db.prepare("SELECT * FROM transcripts ORDER BY id").all(),
    signups: db.prepare("SELECT * FROM university_signups ORDER BY id").all(),
  }
  db.close()
  return out
}
const before = snapshot(dbCopy)
console.log(`old DB: ${source} → copy ${dbCopy}`)
ok(!before.tables.includes("campuses") && before.version === 0, "copy starts on the old schema (no campuses, user_version 0)")

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
async function startServer(extraEnv = {}) {
  const child = spawn(path.join(ROOT, "node_modules/.bin/next"), ["start", "-p", String(PORT), "-H", "127.0.0.1"], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      SQLITE_DB_PATH: dbCopy,
      AUTH_SESSION_SECRET: SECRET,
      ADMIN_EMAIL_ALLOWLIST: "admin@example.edu,advisor@example.edu,unscoped@example.edu",
      SUPER_ADMIN_EMAIL_ALLOWLIST: "admin@example.edu",
      ADMIN_CAMPUS_SCOPES: "advisor@example.edu:NTH",
      DEMO_READ_ONLY: "",
      MC_MANAGER_CALLBACK_BASE_URL: CALLBACK_ORIGIN,
      CAMPUS_TREASURY_ADDRESSES: "",
      NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: "",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let log = ""
  child.stdout.on("data", (d) => (log += d))
  child.stderr.on("data", (d) => (log += d))
  for (let i = 0; i < 120; i++) {
    try {
      await fetch(`${BASE}/api/auth/admin-session`)
      return child
    } catch {
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  child.kill("SIGTERM")
  throw new Error("next start did not come up:\n" + log)
}
const stopServer = (child) =>
  new Promise((resolve) => {
    child.once("exit", resolve)
    child.kill("SIGTERM")
  })

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function sign(claims = {}, secret = SECRET) {
  const now = Math.floor(Date.now() / 1000)
  const payload = Buffer.from(
    JSON.stringify({
      sub: "admin@example.edu", email: "admin@example.edu", name: "Test Admin",
      role: "university_admin", isSuperAdmin: false, provider: "google",
      iat: now, exp: now + 300, ...claims,
    })
  ).toString("base64url")
  return `${payload}.${createHmac("sha256", secret).update(`mc-admin-session-v1.${payload}`).digest("base64url")}`
}
const TOKEN = sign()

async function call(method, url, { body, token = TOKEN, cookie, raw } = {}) {
  const headers = {}
  if (token) headers["x-metacampus-admin-token"] = token
  if (cookie) headers.cookie = cookie
  if (body !== undefined || raw !== undefined) headers["content-type"] = "application/json"
  for (;;) {
    const r = await fetch(`${BASE}${url}`, {
      method, headers, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (r.status === 429) {
      // middleware rate limit (60/min per client); wait it out instead of failing
      const wait = Number(r.headers.get("retry-after") || 5)
      console.log(`      (rate limited, waiting ${wait}s)`)
      await new Promise((res) => setTimeout(res, wait * 1000 + 200))
      continue
    }
    const text = await r.text()
    let json = {}
    try { json = text ? JSON.parse(text) : {} } catch { json = { text } }
    return { status: r.status, json, data: json.data, headers: r.headers }
  }
}

// ---------------------------------------------------------------------------
// Run 1: migration + guard + CRUD
// ---------------------------------------------------------------------------
let run1Counts = null
let server = await startServer()
try {
  // 401 guard
  ok((await call("GET", "/api/admin/campuses", { token: null })).status === 401, "GET /api/admin/campuses without session → 401")
  ok((await call("POST", "/api/admin/departments", { token: null, body: { campusId: 1, name: "X", code: "X" } })).status === 401, "POST /api/admin/departments without session → 401")
  ok((await call("DELETE", "/api/admin/courses/1", { token: null })).status === 401, "DELETE /api/admin/courses/1 without session → 401")
  ok((await call("GET", "/api/admin/campuses", { token: sign({}, "wrong-secret") })).status === 401, "token signed with the wrong secret → 401")
  ok((await call("GET", "/api/admin/campuses", { token: sign({ exp: Math.floor(Date.now() / 1000) - 10 }) })).status === 401, "expired token → 401")
  ok((await call("GET", "/api/admin/campuses", { token: sign({ provider: "github" }) })).status === 401, "non-Google token → 401")
  ok((await call("GET", "/api/admin/campuses", { token: null, cookie: `mc_admin_session=${TOKEN}` })).status === 200, "signed mc_admin_session cookie → 200")

  // Campuses
  const list0 = await call("GET", "/api/admin/campuses")
  ok(list0.status === 200 && Array.isArray(list0.data) && list0.data.length === 0, "migrated DB lists 0 campuses")
  const north = await call("POST", "/api/admin/campuses", { body: { name: "North Campus", code: "NTH", location: "Springfield" } })
  ok(north.status === 201 && north.data.id && north.data.code === "NTH" && north.data.createdAt, "POST campus → 201", `${north.status}`)
  const south = await call("POST", "/api/admin/campuses", { body: { name: "South Campus", code: "STH" } })
  ok(south.status === 201, "POST second campus → 201")
  ok((await call("POST", "/api/admin/campuses", { body: { name: "Other", code: "nth" } })).status === 409, "duplicate campus code (case-insensitive) → 409")
  ok((await call("POST", "/api/admin/campuses", { body: { name: "north campus", code: "N2" } })).status === 409, "duplicate campus name → 409")
  ok((await call("POST", "/api/admin/campuses", { body: { code: "X1" } })).status === 400, "campus without name → 400")
  ok((await call("POST", "/api/admin/campuses", { body: { name: "Bad", code: "no/slash" } })).status === 400, "campus code with invalid characters → 400")
  ok((await call("POST", "/api/admin/campuses", { raw: "{not json" })).status === 400, "invalid JSON → 400")
  ok((await call("POST", "/api/admin/campuses", { body: { name: "X", code: "X", extra: 1 } })).status === 400, "unknown field → 400")
  ok((await call("GET", "/api/admin/campuses/999999")).status === 404, "GET missing campus → 404")
  ok((await call("GET", "/api/admin/campuses/abc")).status === 400, "non-numeric campus id → 400")
  const renamed = await call("PATCH", `/api/admin/campuses/${north.data.id}`, { body: { name: "North Campus (Main)" } })
  ok(renamed.status === 200 && renamed.data.name === "North Campus (Main)" && renamed.data.code === "NTH", "PATCH campus name → 200, code kept")
  ok((await call("PATCH", `/api/admin/campuses/${south.data.id}`, { body: { code: "NTH" } })).status === 409, "PATCH campus to a taken code → 409")
  ok((await call("PATCH", "/api/admin/campuses/999999", { body: { name: "Ghost" } })).status === 404, "PATCH missing campus → 404")
  ok((await call("PATCH", `/api/admin/campuses/${north.data.id}`, { body: { name: "" } })).status === 400, "PATCH campus with empty name → 400")

  // Departments
  const cs = await call("POST", "/api/admin/departments", { body: { campusId: north.data.id, name: "Computer Science", code: "CS" } })
  ok(cs.status === 201 && cs.data.campusId === north.data.id && cs.data.campusName === "North Campus (Main)", "POST department → 201")
  const math = await call("POST", "/api/admin/departments", { body: { campusId: north.data.id, name: "Mathematics", code: "MATH" } })
  ok(math.status === 201, "POST second department → 201")
  ok((await call("POST", "/api/admin/departments", { body: { campusId: north.data.id, name: "Computing", code: "cs" } })).status === 409, "duplicate department code on same campus → 409")
  const csSouth = await call("POST", "/api/admin/departments", { body: { campusId: south.data.id, name: "Computer Science", code: "CS" } })
  ok(csSouth.status === 201, "same department code on another campus → 201")
  ok((await call("POST", "/api/admin/departments", { body: { name: "No Campus", code: "NC" } })).status === 400, "department without campusId → 400")
  ok((await call("POST", "/api/admin/departments", { body: { campusId: 999999, name: "Ghost", code: "G" } })).status === 404, "department under missing campus → 404")
  const northDepts = await call("GET", `/api/admin/departments?campusId=${north.data.id}`)
  ok(northDepts.status === 200 && northDepts.data.length === 2 && northDepts.data.every((d) => d.campusId === north.data.id), "GET departments?campusId filters by campus")
  ok((await call("GET", "/api/admin/departments")).data.length === 3, "GET departments without filter lists all")
  ok((await call("GET", "/api/admin/departments?campusId=abc")).status === 400, "departments?campusId=abc → 400")
  ok((await call("GET", "/api/admin/departments?campusId=999999")).status === 404, "departments?campusId=<missing> → 404")
  const mathEdit = await call("PATCH", `/api/admin/departments/${math.data.id}`, { body: { name: "Mathematics & Statistics" } })
  ok(mathEdit.status === 200 && mathEdit.data.name === "Mathematics & Statistics", "PATCH department → 200")
  ok((await call("PATCH", `/api/admin/departments/${math.data.id}`, { body: { campusId: 999999 } })).status === 404, "PATCH department to missing campus → 404")

  // Courses
  const c101 = await call("POST", "/api/admin/courses", { body: { departmentId: cs.data.id, name: "Intro to Programming", code: "CS101", credits: 4, description: "Sample course" } })
  ok(c101.status === 201 && c101.data.credits === 4 && c101.data.departmentName === "Computer Science", "POST course → 201")
  const c201 = await call("POST", "/api/admin/courses", { body: { departmentId: cs.data.id, name: "Data Structures", code: "CS201", credits: 3 } })
  ok(c201.status === 201, "POST second course → 201")
  ok((await call("POST", "/api/admin/courses", { body: { departmentId: cs.data.id, name: "Dup", code: "cs101" } })).status === 409, "duplicate course code in same department → 409")
  ok((await call("POST", "/api/admin/courses", { body: { departmentId: csSouth.data.id, name: "Intro to Programming", code: "CS101" } })).status === 201, "same course code in another department → 201")
  ok((await call("POST", "/api/admin/courses", { body: { departmentId: cs.data.id, name: "Too Many", code: "CS999", credits: 99 } })).status === 400, "credits out of range → 400")
  ok((await call("POST", "/api/admin/courses", { body: { departmentId: 999999, name: "Ghost", code: "G1" } })).status === 404, "course under missing department → 404")
  const csCourses = await call("GET", `/api/admin/courses?departmentId=${cs.data.id}`)
  ok(csCourses.status === 200 && csCourses.data.length === 2, "GET courses?departmentId filters by department")
  ok((await call("GET", "/api/admin/courses?departmentId=999999")).status === 404, "courses?departmentId=<missing> → 404")
  const c201Edit = await call("PATCH", `/api/admin/courses/${c201.data.id}`, { body: { credits: null, description: "Updated" } })
  ok(c201Edit.status === 200 && c201Edit.data.credits === null && c201Edit.data.description === "Updated", "PATCH course → 200")

  // Archive (not delete): hidden from default lists, still GET-able, restorable
  const archived = await call("POST", `/api/admin/courses/${c201.data.id}/archive`)
  ok(archived.status === 200 && archived.data.archivedAt, "POST course archive → 200 with archivedAt", `${archived.status}`)
  const csAfterArchive = await call("GET", `/api/admin/courses?departmentId=${cs.data.id}`)
  ok(csAfterArchive.status === 200 && csAfterArchive.data.length === 1 && csAfterArchive.data.every((c) => !c.archivedAt), "archived course hidden from default list")
  const csWithArchived = await call("GET", `/api/admin/courses?departmentId=${cs.data.id}&includeArchived=true`)
  ok(csWithArchived.status === 200 && csWithArchived.data.length === 2 && csWithArchived.data.some((c) => c.id === c201.data.id && c.archivedAt), "includeArchived=true lists the archived course")
  ok((await call("GET", `/api/admin/courses/${c201.data.id}`)).status === 200, "GET archived course by id still → 200")
  ok((await call("PATCH", `/api/admin/courses/${c201.data.id}`, { body: { name: "Nope" } })).status === 409, "PATCH archived course → 409")
  const reused = await call("POST", "/api/admin/courses", { body: { departmentId: cs.data.id, name: "Dup archived code", code: "CS201" } })
  ok(reused.status === 201, "archived course code can be reused on a new active course → 201")
  ok((await call("POST", `/api/admin/courses/${c201.data.id}/unarchive`)).status === 409, "unarchive conflicts with the reused active code → 409")
  ok((await call("POST", `/api/admin/courses/${reused.data.id}/archive`)).status === 200, "archive the reused course so the original can be restored")
  const restored = await call("POST", `/api/admin/courses/${c201.data.id}/unarchive`)
  ok(restored.status === 200 && restored.data.archivedAt == null && (await call("GET", `/api/admin/courses?departmentId=${cs.data.id}`)).data.length === 2, "POST course unarchive restores it to the default list")

  // Cascade: archiving a campus archives its departments and courses; unarchive does not cascade
  const cascade = await call("POST", `/api/admin/campuses/${south.data.id}/archive`)
  ok(cascade.status === 200 && cascade.data.archivedAt, "POST campus archive → 200")
  ok((await call("GET", "/api/admin/campuses")).data.every((c) => c.id !== south.data.id), "archived campus hidden from default list")
  const southDept = await call("GET", `/api/admin/departments/${csSouth.data.id}`)
  ok(southDept.status === 200 && southDept.data.archivedAt, "department under archived campus was cascade-archived")
  ok((await call("PATCH", `/api/admin/campuses/${south.data.id}`, { body: { location: "Elsewhere" } })).status === 409, "PATCH archived campus → 409")
  ok((await call("POST", "/api/admin/departments", { body: { campusId: south.data.id, name: "New Dept", code: "ND" } })).status === 409, "cannot add a department to an archived campus → 409")
  ok((await call("POST", `/api/admin/departments/${csSouth.data.id}/unarchive`)).status === 409, "cannot unarchive a department while its campus is archived → 409")
  const southRestored = await call("POST", `/api/admin/campuses/${south.data.id}/unarchive`)
  ok(southRestored.status === 200 && southRestored.data.archivedAt == null, "POST campus unarchive restores the campus only")
  ok((await call("GET", `/api/admin/departments/${csSouth.data.id}`)).data.archivedAt, "unarchive campus does not unarchive its departments")
  ok((await call("POST", `/api/admin/departments/${csSouth.data.id}/unarchive`)).status === 200, "department can be unarchived after its campus is restored")

  // No delete: DELETE is not offered, so every admin DELETE → 405 and nothing is removed
  for (const [path, label] of [
    [`/api/admin/campuses/${north.data.id}`, "campus"],
    [`/api/admin/departments/${cs.data.id}`, "department"],
    [`/api/admin/courses/${c201.data.id}`, "course"],
  ]) {
    const r = await call("DELETE", path)
    ok(r.status === 405, `DELETE ${label} → 405`, `${r.status}`)
    ok((await call("GET", path)).status === 200, `${label} still there after DELETE attempt`)
  }
  ok((await call("DELETE", "/api/admin/campuses")).status === 405, "DELETE on the campuses list → 405")

  // Students, link, import, treasury seed queue, campus scoping
  ok((await call("GET", "/api/students", { token: null })).status === 401, "GET /api/students without session → 401")
  const st1 = await call("POST", "/api/students", { body: { campusId: north.data.id, studentId: "S10001", name: "Alex Example" } })
  ok(st1.status === 201 && st1.data.studentId === "S10001" && st1.data.source === "single" && !st1.data.studentHash, "POST /api/students → 201")
  ok((await call("POST", "/api/students", { body: { campusId: north.data.id, studentId: "S10001" } })).status === 409, "duplicate Student ID on the same campus → 409")
  const batch = await call("POST", "/api/students/import", { body: { campusId: north.data.id, rows: [
    { studentId: "S10001", name: "Alex Example" },
    { studentId: "S10002" },
    { student_id: "S10003", name: "Casey Example" },
  ] } })
  ok(batch.status === 200 && batch.data.summary.created === 2 && batch.data.summary.unchanged === 1, "SIS import is idempotent and returns per-row results", JSON.stringify(batch.data?.summary))
  const csvImport = await fetch(`${BASE}/api/students/import?campusId=${north.data.id}`, {
    method: "POST",
    headers: { "content-type": "text/csv", "x-metacampus-admin-token": TOKEN },
    body: "student_id,name\nS10004,Dana Example\n",
  })
  const csvJson = await csvImport.json()
  ok(csvImport.status === 200 && csvJson.data.summary.created === 1, "CSV import creates a row")
  const acct = algosdk.generateAccount()
  const hash = "mcwallethash0001aa"
  const link = await call("POST", `/api/students/${st1.data.id}/link`, { body: { studentHash: hash, walletAddress: String(acct.addr) } })
  ok(link.status === 200 && link.data.walletAddress === String(acct.addr) && link.data.studentHash === hash, "POST /api/students/:id/link stores hash and wallet")
  ok((await call("POST", `/api/students/${st1.data.id}/link`, { body: { studentHash: hash, walletAddress: "not-an-address" } })).status === 400, "invalid Algorand address → 400")
  ok((await call("DELETE", `/api/students/${st1.data.id}`)).status === 405, "DELETE /api/students/:id → 405")
  // Badge requests (ARC-69 issuance queue): admin-only, no delete
  ok((await call("GET", "/api/badge-requests?campusId=1", { token: null })).status === 401, "GET /api/badge-requests without session → 401")
  ok((await call("POST", "/api/badge-requests/approve", { token: null, body: {} })).status === 401, "POST /api/badge-requests/approve without session → 401")
  ok((await call("DELETE", "/api/badge-requests")).status === 405, "DELETE /api/badge-requests → 405")
  ok((await call("DELETE", "/api/badge-requests/1")).status === 405, "DELETE /api/badge-requests/:id → 405")
  const approveNoTreasury = await call("POST", "/api/badge-requests/approve", { body: { campusId: north.data.id, requestHash: "bad" } })
  ok(approveNoTreasury.status === 409 && approveNoTreasury.json.error === "Treasury not configured — super admin can set it in Campuses", "approve before the campus has a Treasury → 409 not configured (the 400 for a bad hash is checked below with a Treasury sign-in)", String(approveNoTreasury.status))
  ok((await call("POST", "/api/badge-requests/1/sealed", { token: null, body: {} })).status === 401, "POST /api/badge-requests/:id/sealed without session → 401")
  ok((await call("DELETE", "/api/badge-requests/1/sealed")).status === 405, "DELETE /api/badge-requests/:id/sealed → 405")
  ok((await call("POST", "/api/badge-requests/1/sealed", { body: { txId: "x" } })).status === 404, "sealed on an unknown issuance → 404")
  ok((await call("POST", "/api/badge-requests/1/release", { token: null, body: {} })).status === 401, "POST /api/badge-requests/:id/release without session → 401")
  ok((await call("DELETE", "/api/badge-requests/1/release")).status === 405, "DELETE /api/badge-requests/:id/release → 405")
  ok((await call("POST", "/api/badge-requests/1/release", { body: {} })).status === 404, "release on an unknown issuance → 404")
  // Off-chain badge requests: admin-only, no delete; the old Treasury pool routes are gone
  ok((await call("POST", "/api/badge-requests", { token: null, body: {} })).status === 401, "POST /api/badge-requests without session → 401")
  ok((await call("POST", "/api/badge-requests/verify", { token: null, body: {} })).status === 401, "POST /api/badge-requests/verify without session → 401")
  ok((await call("POST", "/api/badge-requests", { body: { campusId: north.data.id, studentRowId: 999999, walletAddress: "X" } })).status === 400, "record a request with a bad wallet address → 400")
  const emptyQueue = await call("GET", `/api/badge-requests?campusId=${north.data.id}`)
  ok(emptyQueue.status === 200 && emptyQueue.data.requests.length === 0 && emptyQueue.data.mcTokenAsaId === 773957514, "badge request list starts empty and names mC Token (ASA 773957514)")
  ok((await call("GET", "/api/treasury/blank-mc-tokens")).status === 404 && (await call("POST", "/api/treasury/blank-mc-tokens/mint-plan", { body: {} })).status === 404, "the old Treasury pool and mint-plan routes are gone (404)")
  ok((await call("GET", `/api/students/${st1.data.id}`)).status === 200, "student still there after DELETE attempt")
  const treasury = await call("GET", `/api/treasury?campusId=${north.data.id}`)
  ok(treasury.status === 200 && treasury.data.balances.treasuryConfigured === false && treasury.data.balances.mcToken === "not configured", "treasury page shows not configured when address and ASA id are unset")
  ok(treasury.data.seedQueue.some((s) => s.id === st1.data.id), "linked student appears on the seed queue")
  const noTreasurySeed = await call("POST", "/api/treasury/seeds", { body: { campusId: north.data.id, studentId: st1.data.id } })
  ok(noTreasurySeed.status === 409 && noTreasurySeed.json.error === "Treasury not configured — super admin can set it in Campuses", "queue seed without a treasury address → 409 with the set-it-in-Campuses message", noTreasurySeed.json.error)
  ok(treasury.data.treasuryMessage === "Treasury not configured — super admin can set it in Campuses" && treasury.data.treasurySource === null, "treasury payload carries the not-configured message")
  ok(!JSON.stringify(treasury.data).includes("192.168."), "treasury payload has no LAN IPs")
  ok(treasury.data.seedNote === "mcseed/1", "treasury seed note is mcseed/1")

  const ADVISOR = sign({ sub: "advisor@example.edu", email: "advisor@example.edu", isSuperAdmin: false, role: "university_admin" })
  const UNSCOPED = sign({ sub: "unscoped@example.edu", email: "unscoped@example.edu", isSuperAdmin: false, role: "university_admin" })
  ok((await call("GET", `/api/admin/campuses/${south.data.id}`, { token: ADVISOR })).status === 403, "university admin GET other campus → 403")
  ok((await call("PATCH", `/api/admin/campuses/${south.data.id}`, { token: ADVISOR, body: { location: "Nope" } })).status === 403, "university admin PATCH other campus → 403")
  ok((await call("POST", "/api/admin/campuses", { token: ADVISOR, body: { name: "West Campus", code: "WST" } })).status === 403, "university admin create campus → 403")
  ok((await call("POST", "/api/students", { token: ADVISOR, body: { campusId: south.data.id, studentId: "S90001" } })).status === 403, "university admin POST student on other campus → 403")
  const scopedCreate = await call("POST", "/api/students", { token: ADVISOR, body: { campusId: north.data.id, studentId: "S80001" } })
  ok(scopedCreate.status === 201, "university admin can create a student on their campus", `${scopedCreate.status}`)
  ok((await call("POST", "/api/students", { token: UNSCOPED, body: { campusId: north.data.id, studentId: "S70001" } })).status === 403, "unscoped university admin write → 403")
  const advisorList = await call("GET", "/api/admin/campuses", { token: ADVISOR })
  ok(advisorList.status === 200 && advisorList.data.every((c) => c.code === "NTH"), "university admin campus list is scoped to NTH")

  // Campus Treasury address (stored on the campus; env is the fallback). No algod call is made here.
  const TREASURY_A = algosdk.encodeAddress(new Uint8Array(32).fill(7))
  const tPath = `/api/admin/campuses/${north.data.id}/treasury`
  ok(advisorList.data[0]?.treasury?.message === "Treasury not configured — super admin can set it in Campuses", "campus list shows the Treasury not-configured message")
  ok((await call("GET", tPath, { token: null })).status === 401, "GET campus Treasury without session → 401")
  ok((await call("PUT", tPath, { token: null, body: { treasuryAddress: TREASURY_A } })).status === 401, "PUT campus Treasury without session → 401")
  ok((await call("PUT", tPath, { token: ADVISOR, body: { treasuryAddress: TREASURY_A } })).status === 403, "university admin PUT campus Treasury → 403")
  ok((await call("PUT", tPath, { body: { treasuryAddress: "not-an-address" } })).status === 400, "super admin PUT invalid Treasury address → 400")
  const setT = await call("PUT", tPath, { body: { treasuryAddress: TREASURY_A } })
  ok(setT.status === 200 && setT.data.campus.treasuryAddress === TREASURY_A && setT.data.change.newAddress === TREASURY_A && setT.data.change.changedBy === "admin@example.edu", "super admin sets the campus Treasury (audit row with the actor)", `${setT.status}`)
  const advT = await call("GET", tPath, { token: ADVISOR })
  ok(advT.status === 200 && advT.data.address === TREASURY_A && advT.data.source === "campus" && advT.data.canEdit === false && advT.data.history.length === 1, "university admin reads the campus Treasury read-only")
  ok((await call("GET", `/api/admin/campuses/${south.data.id}/treasury`, { token: ADVISOR })).status === 403, "university admin GET another campus Treasury → 403")
  ok((await call("DELETE", tPath)).status === 405, "DELETE campus Treasury → 405")
  ok((await call("PATCH", `/api/admin/campuses/${north.data.id}`, { body: { treasuryAddress: TREASURY_A } })).status === 400, "campus PATCH cannot carry treasuryAddress → 400")
  ok((await call("PUT", tPath, { body: { treasuryAddress: algosdk.encodeAddress(new Uint8Array(32)) } })).status === 400, "super admin PUT the all-zero Treasury address → 400")

  // Campus Treasury sign-in with Badge Manager iOS gates Approve and Record seal (any admin role).
  const PROMPT = "Sign in with Badge Manager iOS as the campus Treasury"
  const approveNoAuth = await call("POST", "/api/badge-requests/approve", { body: { campusId: north.data.id, requestHash: "bad" } })
  ok(approveNoAuth.status === 403 && approveNoAuth.json.error === PROMPT && approveNoAuth.json.treasuryAuthRequired === true, "approve without a Treasury sign-in → 403 with the prompt", String(approveNoAuth.status))
  const advisorNoAuth = await call("POST", "/api/badge-requests/approve", { token: ADVISOR, body: { campusId: north.data.id, requestHash: "bad" } })
  ok(advisorNoAuth.status === 403 && advisorNoAuth.json.error === PROMPT, "university admin approve without a Treasury sign-in → 403 with the prompt", String(advisorNoAuth.status))
  ok((await call("POST", "/api/auth/treasury/challenge", { token: null, body: { campusId: north.data.id } })).status === 401, "Treasury challenge without session → 401")
  const southChallenge = await call("POST", "/api/auth/treasury/challenge", { body: { campusId: south.data.id } })
  ok(southChallenge.status === 409 && southChallenge.json.error === "Treasury not configured — super admin can set it in Campuses", "Treasury challenge for a campus with no Treasury → 409 not configured", String(southChallenge.status))
  ok((await call("GET", "/api/auth/treasury/status?sid=x", { token: null })).status === 401, "Treasury status without session → 401")
  ok((await call("POST", "/api/auth/treasury/callback", { token: null, raw: "not json" })).status === 400, "Treasury callback with a bad body → 400")
  // Throwaway Treasury key, generated in memory only, so this test can play Badge Manager iOS.
  const tAcct = algosdk.generateAccount()
  const T_ADDR = tAcct.addr.toString()
  ok((await call("PUT", tPath, { body: { treasuryAddress: T_ADDR } })).status === 200, "super admin sets a new campus Treasury for the sign-in check")
  const ch = await call("POST", "/api/auth/treasury/challenge", { body: { campusId: north.data.id } })
  ok(ch.status === 200 && /^[0-9a-f]{32}$/.test(ch.json.sid) && /^[0-9a-f]{48}$/.test(ch.json.nonce) && ch.json.treasury === T_ADDR && ch.json.deepLink.startsWith("mcbadgemanager://treasury-auth?v=2&purpose=step-up&"), "Treasury challenge → 200 with sid, nonce and the deep link", String(ch.status))
  const tMessage = ["metaCAMPUS Treasury sign-in v2", "purpose: step-up", `origin: ${CALLBACK_ORIGIN}`, `campus: ${north.data.id}`, `treasury: ${T_ADDR}`, "network: testnet", `session: ${ch.json.sid}`, `nonce: ${ch.json.nonce}`].join(String.fromCharCode(10))
  const tSig = Buffer.from(algosdk.signBytes(new TextEncoder().encode(tMessage), tAcct.sk)).toString("base64")
  const cb = await call("POST", "/api/auth/treasury/callback", { token: null, body: { v: 2, sid: ch.json.sid, nonce: ch.json.nonce, address: T_ADDR, signature: tSig } })
  ok(cb.status === 200 && cb.json.ok === true, "Treasury callback with the signed challenge → 200 { ok: true }", String(cb.status))
  const tStatus = await call("GET", `/api/auth/treasury/status?sid=${ch.json.sid}`)
  const tCookie = ((tStatus.headers.get("set-cookie") || "").match(/mc_treasury_auth=[^;]+/) || [])[0]
  ok(tStatus.status === 200 && tStatus.json.status === "verified" && !!tCookie, "Treasury status → verified and sets mc_treasury_auth")
  ok((await call("POST", "/api/badge-requests/approve", { cookie: tCookie, body: { campusId: north.data.id, requestHash: "bad" } })).status === 400, "approve with a Treasury sign-in and a bad hash → 400")
  ok((await call("POST", "/api/badge-requests/approve", { token: ADVISOR, cookie: tCookie, body: { campusId: north.data.id, requestHash: "bad" } })).status === 403, "another admin's Treasury cookie → 403")

  run1Counts = {
    campuses: (await call("GET", "/api/admin/campuses")).data.length,
    departments: (await call("GET", "/api/admin/departments")).data.length,
    courses: (await call("GET", "/api/admin/courses")).data.length,
  }
} finally {
  await stopServer(server)
}

// Migration result on the copy
const after = snapshot(dbCopy)
ok(["campuses", "departments", "courses", "students", "treasury_seeds", "badge_requests", "badge_issuances"].every((t) => after.tables.includes(t)), "copy gained catalog, students, treasury_seeds, badge_requests and badge_issuances tables")
ok(after.version === 9, "PRAGMA user_version is 9 after migration", `${after.version}`)
ok(JSON.stringify(after.transcripts) === JSON.stringify(before.transcripts) && after.transcripts.length >= 1, `existing transcripts row(s) unchanged (${after.transcripts.length})`)
ok(JSON.stringify(after.signups) === JSON.stringify(before.signups) && after.signups.length >= 1, `existing university_signups row(s) unchanged (${after.signups.length})`)
{
  const db = new Database(dbCopy, { readonly: true })
  const fks = [...db.prepare("PRAGMA foreign_key_list(departments)").all(), ...db.prepare("PRAGMA foreign_key_list(courses)").all()]
  ok(fks.length === 2 && fks.every((f) => f.on_delete === "RESTRICT"), "foreign keys declared ON DELETE RESTRICT")
  db.close()
}
if (sourceHash) ok(sha(process.env.OLD_DB) === sourceHash, "original OLD_DB file is unmodified")

// ---------------------------------------------------------------------------
// Run 2: idempotent re-open of the migrated copy
// ---------------------------------------------------------------------------
server = await startServer()
try {
  const campuses = await call("GET", "/api/admin/campuses")
  ok(campuses.status === 200 && run1Counts && campuses.data.length === run1Counts.campuses && run1Counts.campuses > 0, `second start on migrated DB keeps campuses (idempotent migration, ${campuses.data.length})`)
  const depts = await call("GET", "/api/admin/departments")
  const courses = await call("GET", "/api/admin/courses")
  ok(depts.data.length === run1Counts?.departments && courses.data.length === run1Counts?.courses, `…and departments (${depts.data.length}) and courses (${courses.data.length})`)
} finally {
  await stopServer(server)
}
const again = snapshot(dbCopy)
ok(again.version === 9 && JSON.stringify(again.transcripts) === JSON.stringify(before.transcripts) && JSON.stringify(again.signups) === JSON.stringify(before.signups), "old rows still intact after second start")

// ---------------------------------------------------------------------------
// Run 3: catalog writes stay open when DEMO_READ_ONLY=true
// ---------------------------------------------------------------------------
server = await startServer({ DEMO_READ_ONLY: "true" })
try {
  const roCampus = await call("POST", "/api/admin/campuses", { body: { name: "Read-Only Campus", code: "ROC" } })
  ok(roCampus.status === 201 && roCampus.data.code === "ROC", "DEMO_READ_ONLY=true still allows POST /api/admin/campuses", `${roCampus.status}`)
  const roStudent = await call("POST", "/api/students", { body: { campusId: roCampus.data.id, studentId: "SRO001" } })
  ok(roStudent.status === 201, "DEMO_READ_ONLY=true still allows POST /api/students", `${roStudent.status}`)
  const roArchive = await call("POST", `/api/admin/campuses/${roCampus.data.id}/archive`)
  ok(roArchive.status === 200 && roArchive.data.archivedAt, "DEMO_READ_ONLY=true still allows archive")
  const blockedApprove = await call("POST", "/api/badge-requests/approve", { body: {} })
  ok(blockedApprove.status === 503 && blockedApprove.json.readOnly === true, "DEMO_READ_ONLY=true blocks POST /api/badge-requests/approve → 503")
  const blockedSealed = await call("POST", "/api/badge-requests/1/sealed", { body: {} })
  ok(blockedSealed.status === 503 && blockedSealed.json.readOnly === true, "DEMO_READ_ONLY=true blocks POST /api/badge-requests/:id/sealed → 503")
  const blockedRelease = await call("POST", "/api/badge-requests/1/release", { body: {} })
  ok(blockedRelease.status === 503 && blockedRelease.json.readOnly === true, "DEMO_READ_ONLY=true blocks POST /api/badge-requests/:id/release → 503")
  const blockedCreate = await call("POST", "/api/badge-requests", { body: {} })
  ok(blockedCreate.status === 503 && blockedCreate.json.readOnly === true, "DEMO_READ_ONLY=true blocks POST /api/badge-requests → 503")
  const blockedVerify = await call("POST", "/api/badge-requests/verify", { body: {} })
  ok(blockedVerify.status === 503 && blockedVerify.json.readOnly === true, "DEMO_READ_ONLY=true blocks POST /api/badge-requests/verify → 503")
  const blockedMint = await call("POST", "/api/blockchain/mint-badge", { body: {} })
  ok(blockedMint.status === 503 && blockedMint.json.readOnly === true, "DEMO_READ_ONLY=true still blocks POST /api/blockchain/mint-badge → 503")
  const blockedSave = await call("POST", "/api/storage/save", { body: {} })
  ok(blockedSave.status === 503 && blockedSave.json.readOnly === true, "DEMO_READ_ONLY=true still blocks POST /api/storage/save → 503")
  const roTPath = `/api/admin/campuses/1/treasury`
  const roHistBefore = (await call("GET", roTPath)).data?.history?.length
  const roPut = await call("PUT", roTPath, { body: { treasuryAddress: algosdk.encodeAddress(new Uint8Array(32).fill(9)) } })
  ok(roPut.status === 503 && roPut.json.readOnly === true, "DEMO_READ_ONLY=true blocks PUT campus Treasury → 503", String(roPut.status))
  const roPatch = await call("PATCH", roTPath, { body: { treasuryAddress: algosdk.encodeAddress(new Uint8Array(32).fill(9)) } })
  ok(roPatch.status === 503 && roPatch.json.readOnly === true, "DEMO_READ_ONLY=true blocks PATCH campus Treasury → 503", String(roPatch.status))
  const roGet = await call("GET", roTPath)
  ok(roGet.status === 200 && roGet.data.canEdit === false && roGet.data.readOnly === true && roGet.data.history.length === roHistBefore, "DEMO_READ_ONLY=true keeps GET campus Treasury readable (canEdit false), no audit row added", String(roGet.status))
  ok((await call("GET", "/api/admin/campuses")).data.every((c) => c.treasuryReadOnly === true), "DEMO_READ_ONLY=true: campus rows say the Treasury is read-only (the Set Treasury control is hidden)")
  const roChallenge = await call("POST", "/api/auth/treasury/challenge", { body: { campusId: 1 } })
  ok(roChallenge.status === 200 && !roChallenge.json.readOnly, "DEMO_READ_ONLY=true keeps the Treasury sign-in challenge usable", String(roChallenge.status))
  const roStatus = await call("GET", `/api/auth/treasury/status?sid=${roChallenge.json.sid}`)
  ok(roStatus.status === 200 && roStatus.json.status === "pending", "DEMO_READ_ONLY=true keeps the Treasury sign-in status usable")
  const roCb = await call("POST", "/api/auth/treasury/callback", { token: null, body: { v: 2, sid: roChallenge.json.sid, nonce: "0", address: "x", signature: "x" } })
  ok(roCb.status === 401 && !roCb.json.readOnly, "DEMO_READ_ONLY=true keeps the Treasury sign-in callback usable (nonce mismatch → 401, not 503)", String(roCb.status))
} finally {
  await stopServer(server)
}

rmSync(work, { recursive: true, force: true })
console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed")
process.exit(failures ? 1 : 0)
