#!/usr/bin/env node
/**
 * Headless browser check for the /university-admin dashboard wiring to the issuance APIs.
 *
 * Starts `next start` itself (run `npm run build` first) on a fresh temp SQLite database,
 * seeds a campus / department / course through the real admin API, signs a scratch admin
 * session cookie (random AUTH_SESSION_SECRET, never reused), and drives the dashboard with
 * Playwright. The /api/badge-requests* routes are stubbed in the browser (there is no chain
 * here), so the check covers what the UI sends and how it shows each answer:
 *   - list, approve (reserves a blank mC Token), the unsigned seal group [acfg, axfer, afrz],
 *     record seal (txId), release; the old local-storage / approve_badge_request flow is never called
 *   - 409 (MainNet, no blank mC Token, missing holding, duplicate approve) and 503 (algod outage)
 *     shown as clear alerts
 *   - one real (unstubbed) load: with no badge app id configured the real API's notice is shown
 * Nothing is signed or sent. Fake data only (Demo University, DEMO-0001, admin@example.edu).
 *
 *   npm run build
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/admin/e2e-badge-dashboard.mjs
 *
 * PLAYWRIGHT_CORE is optional when `playwright` or `playwright-core` resolves from this repo.
 * CHROMIUM_PATH is optional; otherwise the newest ~/.cache/ms-playwright headless shell is used.
 */
import { spawn } from "node:child_process"
import { createHmac, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import algosdk from "algosdk"

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..")
const PORT = Number(process.env.PORT || 3241)
const BASE = `http://127.0.0.1:${PORT}`
const SECRET = randomBytes(24).toString("hex")

let failures = 0
const ok = (cond, label, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`)
  if (!cond) failures++
}

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_CORE, "playwright", "playwright-core"].filter(Boolean)
  for (const c of candidates) {
    try {
      return require(c)
    } catch {}
  }
  console.error("playwright-core not found. Set PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core (scratch install; not a repo dependency).")
  process.exit(2)
}
function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH
  const base = path.join(homedir(), ".cache", "ms-playwright")
  if (!existsSync(base)) return undefined
  const dirs = readdirSync(base).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()
  for (const d of dirs) {
    for (const sub of ["chrome-linux/headless_shell", "chrome-headless-shell-linux64/chrome-headless-shell"]) {
      const p = path.join(base, d, sub)
      if (existsSync(p)) return p
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Server on a fresh temp DB
// ---------------------------------------------------------------------------
const work = mkdtempSync(path.join(tmpdir(), "mc-dashboard-"))
const dbPath = path.join(work, "metacampus.db")
async function startServer() {
  const child = spawn(path.join(ROOT, "node_modules/.bin/next"), ["start", "-p", String(PORT), "-H", "127.0.0.1"], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      SQLITE_DB_PATH: dbPath,
      AUTH_SESSION_SECRET: SECRET,
      ADMIN_EMAIL_ALLOWLIST: "admin@example.edu",
      SUPER_ADMIN_EMAIL_ALLOWLIST: "admin@example.edu",
      DEMO_READ_ONLY: "",
      DATABASE_URL: "",
      NEXT_PUBLIC_BADGE_APP_ID: "",
      NEXT_PUBLIC_ALGORAND_APP_ID: "",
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
function sign(claims = {}) {
  const now = Math.floor(Date.now() / 1000)
  const payload = Buffer.from(
    JSON.stringify({
      sub: "admin@example.edu", email: "admin@example.edu", name: "Demo Admin",
      role: "super_admin", isSuperAdmin: true, provider: "google", iat: now, exp: now + 900, ...claims,
    })
  ).toString("base64url")
  return `${payload}.${createHmac("sha256", SECRET).update(`mc-admin-session-v1.${payload}`).digest("base64url")}`
}
const TOKEN = sign()
async function api(method, url, body) {
  const r = await fetch(`${BASE}${url}`, {
    method,
    headers: { "x-metacampus-admin-token": TOKEN, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await r.json().catch(() => ({}))
  return { status: r.status, data: json.data, json }
}

// ---------------------------------------------------------------------------
// Fixtures (fake addresses; no real wallets)
// ---------------------------------------------------------------------------
const addr = (n) => algosdk.encodeAddress(new Uint8Array(32).fill(n))
const TREASURY = addr(31)
const ALEX = addr(32)
const JORDAN = addr(33)
const STRANGER = addr(34)
const H_ALEX = "a1".repeat(24)
const H_JORDAN = "b2".repeat(24)
const H_STRANGER = "c3".repeat(24)
const H_SEALED = "d4".repeat(24)
const TXID = "S".repeat(52)

function sealOf(asaId, student) {
  const noteJson = JSON.stringify({ standard: "arc69", properties: { session_asa: 880001 } })
  return {
    atomic: true, network: "testnet", signed: false,
    instruction: "The student must opt in first. A human signs all three with the issuer wallet as one atomic group.",
    steps: [
      { index: 0, type: "acfg", from: TREASURY, assetId: asaId, manager: TREASURY, freeze: TREASURY, clawback: TREASURY, reserve: "", noteJson, noteBytes: noteJson.length },
      { index: 1, type: "axfer", from: TREASURY, to: student, assetId: asaId, amount: 1 },
      { index: 2, type: "afrz", from: TREASURY, target: student, assetId: asaId, frozen: true },
    ],
  }
}
function issuance(id, campusId, hash, student, asaId, status, extra = {}) {
  return {
    id, campusId, requestHash: hash, studentRowId: 1, courseId: 1, sessionAsa: 880001, walletAddress: student,
    issuerAddress: TREASURY, term: "Fall 2026", hashVerified: false, status, asaId, seal: sealOf(asaId, student),
    network: "testnet", approvedAt: "2026-12-01T18:00:00.000Z", approvedBy: "admin@example.edu",
    sealTxId: status === "sealed" ? TXID : null, sealedAt: status === "sealed" ? "2026-12-01T19:00:00.000Z" : null,
    sealedBy: null, sealChainVerified: status === "sealed", releasedAt: null, releasedBy: null, note: {}, ...extra,
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
const { chromium } = loadPlaywright()
const server = await startServer()
let browser
try {
  const campus = await api("POST", "/api/admin/campuses", { name: "Demo University", code: "DEMO" })
  ok(campus.status === 201, "seed: campus Demo University (DEMO)", String(campus.status))
  const dept = await api("POST", "/api/admin/departments", { campusId: campus.data.id, name: "Computer Science", code: "CS" })
  const course = await api("POST", "/api/admin/courses", { departmentId: dept.data.id, name: "Intro to Programming", code: "CS101" })
  ok(dept.status === 201 && course.status === 201, "seed: department and course CS101")
  const CID = campus.data.id

  browser = await chromium.launch({ headless: true, executablePath: chromiumPath() })
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } })
  await context.addCookies([{ name: "mc_admin_session", value: TOKEN, domain: "127.0.0.1", path: "/", httpOnly: true, secure: false, sameSite: "Lax" }])
  const page = await context.newPage()
  page.on("dialog", (d) => void d.accept())

  // Every request the page makes, to prove the old flow is never used.
  const seen = []
  page.on("request", (r) => seen.push(`${r.method()} ${new URL(r.url()).pathname}`))

  // --- 1. Real API (unstubbed): no badge app id → the real notice, no requests -----------
  await page.goto(`${BASE}/university-admin`)
  const realNotice = page.getByTestId("queue-notices")
  await realNotice.waitFor({ timeout: 30000 })
  ok(/NEXT_PUBLIC_BADGE_APP_ID is not set/.test(await realNotice.innerText()), "real API: dashboard loads GET /api/badge-requests and shows the server notice (no badge app id here)")
  ok(seen.includes(`GET /api/badge-requests`), "real API: dashboard called GET /api/badge-requests?campusId=")
  ok((await page.getByTestId("badge-request").count()) === 0, "real API: no requests listed")
  ok(!/Showing local requests only/.test(await page.content()), 'no "Showing local requests only" text')

  // --- 2. Stubbed issuance API (stateful) ----------------------------------------------
  const state = {
    issuances: [
      issuance(41, CID, H_SEALED, ALEX, 700040, "sealed"),
      issuance(42, CID, H_JORDAN, JORDAN, 700042, "seal_queued"),
    ],
    nextApprove: null, // { status, body } to force an error answer
    posts: [],
  }
  const student = (id, sid) => ({ id, studentId: sid, studentHash: "e".repeat(64) })
  const rowsNow = () => {
    const byHash = new Map(state.issuances.filter((i) => i.status !== "released").map((i) => [i.requestHash, i]))
    const view = (h) => {
      const i = byHash.get(h)
      return i ? { id: i.id, status: i.status, asaId: i.asaId, courseId: i.courseId, sessionAsa: i.sessionAsa, term: i.term, approvedAt: i.approvedAt } : null
    }
    return [
      { requestHash: H_ALEX, sender: ALEX, requestedAt: 1795720617, txId: "R".repeat(52), student: student(1, "DEMO-0001"), issuance: view(H_ALEX) },
      { requestHash: H_JORDAN, sender: JORDAN, requestedAt: 1795720660, txId: null, student: student(2, "DEMO-0002"), issuance: view(H_JORDAN) },
      { requestHash: H_STRANGER, sender: STRANGER, requestedAt: 1795720700, txId: null, student: null, issuance: null },
      { requestHash: H_SEALED, sender: ALEX, requestedAt: 1795720500, txId: null, student: student(1, "DEMO-0001"), issuance: view(H_SEALED) },
    ]
  }
  const reply = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
  await page.route(/\/api\/badge-requests(\/|\?|$)/, async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    const p = u.pathname
    if (req.method() === "GET" && p === "/api/badge-requests") {
      return reply(route, 200, { success: true, data: { appId: 777000, notices: [], studentIdVerify: false, hiddenUnlinked: 0, requests: rowsNow(), issuances: state.issuances } })
    }
    const body = req.postData() ? JSON.parse(req.postData()) : null
    state.posts.push({ method: req.method(), path: p, body })
    if (req.method() === "POST" && p === "/api/badge-requests/approve") {
      if (state.nextApprove) {
        const f = state.nextApprove
        state.nextApprove = null
        return reply(route, f.status, { success: false, error: f.error, ...(f.extra || {}) })
      }
      const rec = issuance(43, CID, body.requestHash, ALEX, 700043, "seal_queued", { sessionAsa: body.sessionAsa, term: body.term, courseId: body.courseId })
      state.issuances.push(rec)
      return reply(route, 201, { success: true, data: { ...rec, unsignedTxns: ["QUNGRw==", "QVhGRVI=", "QUZSWg=="] } })
    }
    const m = p.match(/^\/api\/badge-requests\/(\d+)(?:\/(sealed|release))?$/)
    if (m) {
      const rec = state.issuances.find((i) => i.id === Number(m[1]))
      if (!rec) return reply(route, 404, { success: false, error: "Issuance not found" })
      if (req.method() === "GET" && !m[2]) return reply(route, 200, { success: true, data: { ...rec, unsignedTxns: null, notice: "Node unavailable: unsigned transactions were not built. The stored plan is unchanged; try again." } })
      if (m[2] === "sealed") {
        Object.assign(rec, { status: "sealed", sealTxId: body.txId, sealedAt: new Date().toISOString(), sealChainVerified: true })
        return reply(route, 200, { success: true, data: rec })
      }
      if (m[2] === "release") {
        Object.assign(rec, { status: "released", releasedAt: new Date().toISOString() })
        return reply(route, 200, { success: true, data: rec })
      }
    }
    return reply(route, 500, { success: false, error: "unexpected route in test stub" })
  })

  await page.getByRole("button", { name: "Refresh" }).click()
  const card = (h) => page.locator(`[data-testid="badge-request"][data-request-hash="${h}"]`)
  await card(H_ALEX).waitFor()
  ok((await page.getByTestId("badge-request").count()) === 4, "queue lists the 4 on-chain requests")
  const stat = async (id) => (await page.getByTestId(`stat-${id}`).innerText()).trim()
  ok((await stat("awaiting")) === "2" && (await stat("seal-queued")) === "1" && (await stat("sealed")) === "1" && (await stat("total")) === "4", "stats: 2 awaiting, 1 seal pending, 1 sealed metaBADGE, 4 total")
  ok(/Sealed metaBADGE/.test(await card(H_SEALED).innerText()) && /metaBADGE ASA/.test(await card(H_SEALED).innerText()) && /chain-verified/.test(await card(H_SEALED).innerText()), "sealed request shows as a sealed metaBADGE with its ASA and seal txn")
  ok(/Reserved blank mC Token ASA/.test(await card(H_JORDAN).innerText()) && !/metaBADGE ASA/.test(await card(H_JORDAN).innerText()), "seal-pending request shows a reserved blank mC Token, not a metaBADGE")
  ok(await card(H_STRANGER).getByRole("button", { name: /Approve/ }).isDisabled(), "approve is disabled for a requester not linked to an active student")
  ok((await card(H_SEALED).getByRole("button", { name: /Approve/ }).count()) === 0, "a sealed metaBADGE has no approve, release or delete action")

  // Approve: validation, then MainNet 409, no blank mC Token 409, algod 503, duplicate 409, success.
  const alex = card(H_ALEX)
  await alex.getByRole("button", { name: "Approve…" }).click()
  await alex.getByTestId("approve-form").waitFor()
  await alex.getByRole("button", { name: "Approve and queue seal group" }).click()
  ok(/Pick a course/.test(await alex.getByTestId("issuance-error").innerText()) && state.posts.length === 0, "an incomplete approve form is caught in the page; nothing is posted")
  await alex.getByLabel("Course").selectOption(String(course.data.id))
  await alex.getByLabel("Term").fill("Fall 2026")
  await alex.getByLabel("Session ASA id").fill("880001")
  await alex.getByLabel("SLOs").fill("Write programs\n\nTest programs")

  const tryApprove = async (f) => {
    state.nextApprove = f
    await alex.getByRole("button", { name: "Approve and queue seal group" }).click()
    const alert = alex.getByTestId("issuance-error")
    await page.waitForFunction(
      ([h, status]) => document.querySelector(`[data-request-hash="${h}"] [data-testid="issuance-error"]`)?.getAttribute("data-status") === String(status),
      [H_ALEX, f.status]
    )
    return alert.innerText()
  }
  const tMain = await tryApprove({ status: 409, error: "metaBADGE issuance is TestNet only for now. MainNet is blocked and is not targeted this release; account recovery and reissue are pending next release." })
  ok(/MainNet is blocked \(409\)/.test(tMain) && /pending next release/.test(tMain), "MainNet 409 shows \"MainNet is blocked (409)\" and the server message")
  const tPool = await tryApprove({ status: 409, error: "No blank mC Token available; mint more first" })
  ok(/Not allowed right now \(409\)/.test(tPool) && /No blank mC Token available/.test(tPool), "missing blank mC Token 409 shows clearly")
  const tHold = await tryApprove({ status: 409, error: "The Treasury does not hold blank mC Token 700043 (holding 0)." })
  ok(/\(409\)/.test(tHold) && /holding 0/.test(tHold), "missing holding 409 shows clearly")
  const t503 = await tryApprove({ status: 503, error: "Algorand node unavailable: could not confirm the network is not MainNet. Nothing was saved; try again." })
  ok(/Algorand node unavailable \(503\)/.test(t503) && /Nothing was saved/.test(t503), "algod outage 503 shows \"Algorand node unavailable (503)\"")
  const tDup = await tryApprove({ status: 409, error: "Already approved: this badge request is waiting for its seal group to be signed. Record the seal, or release the blank mC Token before approving again.", extra: { status: "seal_queued", issuanceId: 99 } })
  ok(/Already approved \(409\)/.test(tDup) && /waiting for its seal group/.test(tDup), "duplicate approve 409 shows \"Already approved (409)\" with a plain message")

  state.nextApprove = null
  await alex.getByRole("button", { name: "Approve and queue seal group" }).click()
  await alex.getByTestId("seal-group").waitFor()
  const approvePost = state.posts.filter((x) => x.path === "/api/badge-requests/approve").at(-1)
  ok(
    approvePost && approvePost.body.campusId === CID && approvePost.body.requestHash === H_ALEX && approvePost.body.courseId === course.data.id &&
      approvePost.body.term === "Fall 2026" && approvePost.body.sessionAsa === 880001 && JSON.stringify(approvePost.body.slo) === '["Write programs","Test programs"]' &&
      Object.keys(approvePost.body).length === 6,
    "approve POSTs { campusId, requestHash, courseId, term, sessionAsa, slo } to /api/badge-requests/approve",
    JSON.stringify(approvePost?.body)
  )
  ok((await alex.getAttribute("data-stage")) === "seal_queued", "after approve the request is seal pending")
  const steps = await Promise.all([0, 1, 2].map((i) => alex.getByTestId(`seal-step-${i}`).innerText()))
  ok(/^\[0\] acfg seal blank mC Token 700043 with its ARC-69 note/.test(steps[0]) && /^\[1\] axfer transfer 1 of 700043 to the student/.test(steps[1]) && /^\[2\] afrz freeze the student holding/.test(steps[2]), "seal group shown in order: [0] acfg seal, [1] axfer, [2] afrz", steps.join(" | "))
  ok((await alex.getByTestId("unsigned-txns").inputValue()).split("\n").length === 3, "the 3 unsigned transactions are shown for a human to sign (nothing signed or sent)")
  ok(state.issuances.filter((i) => i.requestHash === H_ALEX).length === 1, "one issuance created")

  // Show the seal group for the older seal-pending request (node down → notice).
  const jordan = card(H_JORDAN)
  await jordan.getByRole("button", { name: "Show unsigned seal group" }).click()
  await jordan.getByTestId("seal-group-notice").waitFor()
  ok(/Node unavailable/.test(await jordan.getByTestId("seal-group-notice").innerText()), "GET /:id with algod down shows the node-unavailable notice instead of txns")

  // Record seal: bad txId caught in the page; good txId posts { txId }.
  const postsBefore = state.posts.length
  await alex.getByLabel("Seal transaction id").fill("not-a-txid")
  await alex.getByRole("button", { name: "Record seal" }).click()
  ok(/52-character/.test(await alex.getByTestId("issuance-error").innerText()) && state.posts.length === postsBefore, "a malformed seal txId is caught in the page; nothing is posted")
  const goodTx = "T".repeat(52)
  await alex.getByLabel("Seal transaction id").fill(goodTx)
  await alex.getByRole("button", { name: "Record seal" }).click()
  await page.waitForFunction((h) => document.querySelector(`[data-request-hash="${h}"]`)?.getAttribute("data-stage") === "sealed", H_ALEX)
  const sealPost = state.posts.find((x) => x.path === "/api/badge-requests/43/sealed")
  ok(sealPost && sealPost.method === "POST" && sealPost.body.txId === goodTx && Object.keys(sealPost.body).length === 1, "record seal POSTs { txId } to /api/badge-requests/:id/sealed")
  ok(/Sealed metaBADGE/.test(await alex.innerText()), "after the seal the request shows as a sealed metaBADGE")
  ok((await stat("sealed")) === "2" && (await stat("awaiting")) === "1", "stats update after the seal")

  // Release the other seal-pending request.
  await jordan.getByRole("button", { name: /Release blank mC Token/ }).click()
  await page.waitForFunction((h) => document.querySelector(`[data-request-hash="${h}"]`)?.getAttribute("data-stage") === "awaiting", H_JORDAN)
  const relPost = state.posts.find((x) => x.path === "/api/badge-requests/42/release")
  ok(relPost && relPost.method === "POST", "release POSTs to /api/badge-requests/:id/release")
  ok((await jordan.getByRole("button", { name: "Approve…" }).count()) === 1, "a released request can be approved again")

  // Filter
  await page.getByRole("button", { name: "Sealed", exact: true }).click()
  ok((await page.getByTestId("badge-request").count()) === 2, "Sealed filter shows the 2 sealed metaBADGES")
  await page.getByRole("button", { name: "All", exact: true }).click()

  // No old flow, no deletes, no signing endpoints.
  const bad = seen.filter((s) => /\/api\/admin\/badge-requests\/chain|\/api\/storage\/|\/api\/blockchain\/(approve-badge|mint-badge|badge-request)|^DELETE /.test(s))
  ok(bad.length === 0, "the dashboard never called the old flow (chain merge, storage, /api/blockchain/*) or DELETE", bad.join(", "))
  const writes = state.posts.filter((x) => x.method !== "GET")
  ok(writes.length > 0 && writes.every((x) => x.method === "POST" && /^\/api\/badge-requests\/(approve|\d+\/(sealed|release))$/.test(x.path)), "every write went to approve, sealed or release", writes.map((x) => `${x.method} ${x.path}`).join(", "))
} finally {
  if (browser) await browser.close().catch(() => {})
  await new Promise((resolve) => {
    server.once("exit", resolve)
    server.kill("SIGTERM")
  })
  rmSync(work, { recursive: true, force: true })
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
