#!/usr/bin/env node
/**
 * Headless browser check for the /university-admin dashboard wiring to the issuance APIs.
 *
 * Starts `next start` itself (run `npm run build` first) on a fresh temp SQLite database,
 * seeds a campus / department / course through the real admin API, signs a scratch admin
 * session cookie (random AUTH_SESSION_SECRET, never reused), and drives the dashboard with
 * Playwright. First, against the real API (no chain calls): record a badge request for a linked
 * student and verify the student's identity and wallet. Then the /api/badge-requests* routes are
 * stubbed in the browser (there is no chain here), so the check covers what the UI sends and how
 * it shows each answer:
 *   - list, approve, the unsigned seal group [axfer of 1 mC Token with the seal note, afrz],
 *     including the clawback-authority transfer for a later metaBADGE, record seal (txId), release;
 *     the old local-storage / approve_badge_request flow is never called
 *   - 409 (MainNet, wallet not opted in to mC Token, Treasury holds none, duplicate approve) and
 *     503 (algod outage) shown as clear alerts
 *   - campus Treasury sign-in (real API): Approve and Record seal disabled with the prompt until
 *     the Treasury signs in with Badge Manager iOS; the dialog shows the QR and deep link, this
 *     test signs the challenge with a throwaway key (algosdk.generateAccount, memory only) and POSTs
 *     the callback, and the dialog's status poll sets the cookie and enables the buttons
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
// The Treasury QR callback origin (MC_MANAGER_CALLBACK_BASE_URL). next start is production, so it must be https;
// the test posts the callback to BASE itself, so this origin is never contacted (TEST-NET-1 address).
const CALLBACK_ORIGIN = "https://192.0.2.10:8443"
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
      MC_LIVE_TESTNET: "",
      MC_MANAGER_CALLBACK_BASE_URL: CALLBACK_ORIGIN,
      CAMPUS_TREASURY_ADDRESSES: "",
      NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS: "",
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
const RILEY = addr(34)
const STRANGER_UNLINKED = addr(36)
const SAM = addr(35)
const H_ALEX = "a1".repeat(24)
const H_JORDAN = "b2".repeat(24)
const H_RILEY = "c3".repeat(24)
const H_SEALED = "d4".repeat(24)
const H_SAM = "e5".repeat(24)
const MC = 773957514
const TXID = "S".repeat(52)

function sealOf(asaId, student, path = "axfer") {
  const noteJson = JSON.stringify({ standard: "arc69", properties: { session_asa: 880001 } })
  return {
    atomic: true, network: "testnet", signed: false, transferPath: path,
    instruction: "The student must be opted in to mC Token. A human signs both with the Treasury wallet as one atomic group.",
    steps: [
      { index: 0, type: "axfer", path, from: TREASURY, assetSender: path === "clawback" ? TREASURY : null, to: student, assetId: asaId, amount: 1, noteJson, noteBytes: noteJson.length },
      { index: 1, type: "afrz", from: TREASURY, target: student, assetId: asaId, frozen: true },
    ],
  }
}
function issuance(id, campusId, hash, student, asaId, status, extra = {}, path = "axfer") {
  return {
    id, campusId, requestHash: hash, studentRowId: 1, courseId: 1, sessionAsa: 880001, walletAddress: student,
    issuerAddress: TREASURY, term: "Fall 2026", hashVerified: false, status, asaId, seal: sealOf(asaId, student, path),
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

  // --- 1. Real API (unstubbed, no chain): record a request, then verify identity and wallet ---
  const linked = await api("POST", "/api/students", { campusId: CID, studentId: "DEMO-0001", studentHash: "e".repeat(64), walletAddress: ALEX })
  ok(linked.status === 201, "seed: linked student DEMO-0001", String(linked.status))
  await page.goto(`${BASE}/university-admin`)
  const newReq = page.getByTestId("new-request")
  await newReq.waitFor({ timeout: 30000 })
  await page.waitForFunction(() => document.querySelectorAll('select[aria-label="Student"] option').length > 1, null, { timeout: 30000 })
  ok(seen.includes(`GET /api/badge-requests`), "real API: dashboard called GET /api/badge-requests?campusId=")
  ok((await page.getByTestId("badge-request").count()) === 0, "real API: no requests listed")
  ok(!/Showing local requests only/.test(await page.content()), 'no "Showing local requests only" text')
  await newReq.getByLabel("Student").selectOption(String(linked.data.id))
  ok((await newReq.innerText()).includes(ALEX), "the form shows the student's linked wallet")
  await newReq.getByRole("button", { name: "Record request" }).click()
  const realCard = page.getByTestId("badge-request").first()
  await realCard.waitFor({ timeout: 15000 })
  ok((await realCard.getAttribute("data-stage")) === "unverified" && /not verified yet/.test(await realCard.getByTestId("wallet-verification").innerText()), "real API: a request recorded without verification waits for identity and wallet verification")
  ok((await realCard.getByRole("button", { name: "Approve…" }).count()) === 0, "real API: an unverified request has no approve action")
  await realCard.getByRole("button", { name: "Verify identity and wallet" }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="badge-request"]')?.getAttribute("data-stage") === "awaiting", null, { timeout: 15000 })
  ok(/verified/.test(await realCard.getByTestId("wallet-verification").innerText()) && /admin@example\.edu/.test(await realCard.getByTestId("wallet-verification").innerText()), "real API: verify records who verified the identity and wallet")
  ok(seen.includes("POST /api/badge-requests") && seen.includes("POST /api/badge-requests/verify"), "real API: the form POSTs /api/badge-requests and /api/badge-requests/verify")
  const realList = await api("GET", `/api/badge-requests?campusId=${CID}`)
  ok(realList.status === 200 && realList.data.requests.length === 1 && realList.data.requests[0].walletVerifiedAt && realList.data.requests[0].verifiedBy === "admin@example.edu" && realList.data.mcTokenAsaId === MC, "real API: the request is stored off-chain with walletVerifiedAt and verifiedBy")

  // --- 1a. Campus Treasury sign-in with Badge Manager iOS (real API, no chain) ---------------
  const PROMPT = "Sign in with Badge Manager iOS as the campus Treasury"
  ok(realList.data.treasuryAuth && realList.data.treasuryAuth.authorized === false && /Treasury not configured/.test(realList.data.treasuryAuth.message), "treasury auth: campus without a Treasury → not authorized, not-configured message")
  // Throwaway Treasury key, generated in memory only, so this test can play Badge Manager iOS.
  const treasuryAcct = algosdk.generateAccount()
  const T_ADDR = treasuryAcct.addr.toString()
  const setT = await api("PUT", `/api/admin/campuses/${CID}/treasury`, { treasuryAddress: T_ADDR })
  ok(setT.status === 200, "treasury auth: super admin sets the campus Treasury", String(setT.status))
  const approveNoAuth = await api("POST", "/api/badge-requests/approve", { campusId: CID, requestHash: realList.data.requests[0].requestHash, courseId: course.data.id, term: "Fall 2026", sessionAsa: 880001 })
  ok(approveNoAuth.status === 403 && approveNoAuth.json.error === PROMPT, "treasury auth: real approve without a Treasury sign-in → 403 with the prompt", String(approveNoAuth.status))
  // Refresh reloads only the queue (a full reload would call /api/auth/admin-session again, which sits
  // on the privileged 20/min limit this page already uses up).
  ok((await page.getByTestId("treasury-auth-prompt").innerText()).includes("Treasury not configured"), "treasury auth: before the Treasury is set, the dashboard says it is not configured")
  await page.getByRole("button", { name: "Refresh" }).click()
  await page.getByTestId("treasury-auth-prompt").filter({ hasText: PROMPT }).waitFor({ timeout: 30000 })
  ok((await page.getByTestId("treasury-auth-prompt").innerText()).includes(PROMPT), "treasury auth: the dashboard shows the prompt")
  const realApproveBtn = page.getByTestId("badge-request").first().getByRole("button", { name: "Approve…" })
  ok(await realApproveBtn.isDisabled(), "treasury auth: Approve is disabled without a Treasury sign-in")
  await page.getByRole("button", { name: "Sign in as campus Treasury" }).click()
  const deepLinkEl = page.getByTestId("treasury-deep-link")
  // The challenge POST is on the same privileged 20/min limit; if it answers 429, wait and use Retry.
  for (let attempt = 0; ; attempt++) {
    await Promise.race([
      deepLinkEl.waitFor({ state: "attached", timeout: 15000 }),
      page.getByTestId("treasury-error").waitFor({ timeout: 15000 }),
    ])
    if ((await deepLinkEl.count()) > 0) break
    if (attempt >= 4) throw new Error("Treasury challenge kept failing: " + (await page.getByTestId("treasury-error").innerText()))
    console.log("      (Treasury challenge rate limited, waiting 20s)")
    await new Promise((r) => setTimeout(r, 20000))
    await page.getByRole("button", { name: "Retry" }).click()
  }
  ok((await page.locator('[data-testid="treasury-sign-in-panel"] svg').count()) >= 1, "treasury auth: the dialog shows a QR code")
  const deepLink = (await deepLinkEl.textContent()).trim()
  const dl = new URL(deepLink)
  ok(deepLink.startsWith("mcbadgemanager://treasury-auth?v=2&purpose=step-up&sid=") && dl.searchParams.get("campus") === String(CID) && dl.searchParams.get("treasury") === T_ADDR && dl.searchParams.get("network") === "testnet" && dl.searchParams.get("callback") === `${CALLBACK_ORIGIN}/api/auth/treasury/callback`, "treasury auth: deep link carries sid, nonce, campus, Treasury, testnet and the callback")
  const message = ["metaCAMPUS Treasury sign-in v2", "purpose: step-up", `origin: ${CALLBACK_ORIGIN}`, `campus: ${CID}`, `treasury: ${T_ADDR}`, "network: testnet", `session: ${dl.searchParams.get("sid")}`, `nonce: ${dl.searchParams.get("nonce")}`].join("\n")
  const signature = Buffer.from(algosdk.signBytes(new TextEncoder().encode(message), treasuryAcct.sk)).toString("base64")
  const cbRes = await fetch(`${BASE}/api/auth/treasury/callback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ v: 2, sid: dl.searchParams.get("sid"), nonce: dl.searchParams.get("nonce"), address: T_ADDR, signature }),
  })
  const cbJson = await cbRes.json().catch(() => ({}))
  ok(cbRes.status === 200 && cbJson.ok === true, "treasury auth: Badge Manager iOS callback (signed challenge) → 200 { ok: true }", String(cbRes.status))
  await page.getByTestId("treasury-verified").waitFor({ timeout: 15000 })
  await page.getByTestId("treasury-auth-ok").waitFor({ timeout: 15000 })
  ok(!(await realApproveBtn.isDisabled()), "treasury auth: after the status poll the dialog closes and Approve is enabled")
  const tCookie = (await context.cookies()).find((c) => c.name === "mc_treasury_auth")
  ok(!!tCookie && tCookie.httpOnly && tCookie.sameSite === "Lax", "treasury auth: the browser holds the httpOnly mc_treasury_auth cookie")
  const otherSession = await fetch(`${BASE}/api/badge-requests?campusId=${CID}`, { headers: { "x-metacampus-admin-token": sign({ name: "Demo Admin (new sign-in)" }), cookie: `mc_treasury_auth=${tCookie?.value}` } }).then((r) => r.json())
  ok(otherSession.data?.treasuryAuth?.authorized === false, "treasury auth: the cookie does not carry over to a different Google session")

  // --- 1b. Student portal (real API): needs proof the caller controls the wallet ---
  // Throwaway key, generated in memory only, so this test can sign the challenge.
  const jordanAcct = algosdk.generateAccount()
  const JORDAN_S = jordanAcct.addr.toString()
  const linkedJ = await api("POST", "/api/students", { campusId: CID, studentId: "DEMO-0002", studentHash: "f".repeat(64), walletAddress: JORDAN_S })
  ok(linkedJ.status === 201, "seed: linked student DEMO-0002", String(linkedJ.status))
  // Same Bearer token format the signed challenge (/api/auth/challenge) issues after the wallet
  // signs, built here with the server's random AUTH_SESSION_SECRET. The challenge endpoint sits on
  // the privileged 20/min limit, which the dashboard page uses up, so the test does not call it.
  const walletToken = (acct) => {
    const payload = Buffer.from(JSON.stringify({ sub: acct.addr.toString(), exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")
    return `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`
  }
  const jordanToken = walletToken(jordanAcct)
  const pub = async (method, url, body, token = jordanToken) => {
    const headers = body ? { "content-type": "application/json" } : {}
    if (token) headers.authorization = `Bearer ${token}`
    const r = await fetch(`${BASE}${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const json = await r.json().catch(() => ({}))
    return { status: r.status, data: json.data, json }
  }
  const filed = await pub("POST", "/api/student/badge-requests", { walletAddress: JORDAN_S })
  ok(filed.status === 201 && filed.data.stage === "pending_verification" && filed.data.filedBy === "student", "student portal: POST /api/student/badge-requests files a request (pending campus verification)", String(filed.status))
  const adminAfter = await api("GET", `/api/badge-requests?campusId=${CID}`)
  const adminRow = adminAfter.data.requests.find((r) => r.requestHash === filed.data.requestHash)
  ok(!!adminRow && adminRow.walletAddress === JORDAN_S && adminRow.walletVerifiedAt === null && adminRow.student?.studentId === "DEMO-0002", "student portal: the student-filed request is in the admin queue, unverified")
  const mine = await pub("GET", `/api/student/badge-requests?walletAddress=${JORDAN_S}`)
  ok(mine.status === 200 && mine.data.linked && mine.data.requests.some((r) => r.requestHash === filed.data.requestHash && r.stage === "pending_verification") && mine.data.mcTokenAsaId === MC, "student portal: GET lists the student's request as pending campus verification")
  const again = await pub("POST", "/api/student/badge-requests", { walletAddress: JORDAN_S })
  ok(again.status === 409 && /already have a badge request/.test(again.json.error), "student portal: a second request while one is open → 409")
  const noProof = await pub("POST", "/api/student/badge-requests", { walletAddress: JORDAN_S }, null)
  ok(noProof.status === 401, "student portal: POST without wallet proof → 401", String(noProof.status))
  const noProofGet = await pub("GET", `/api/student/badge-requests?walletAddress=${JORDAN_S}`, undefined, null)
  ok(noProofGet.status === 401, "student portal: GET without wallet proof → 401", String(noProofGet.status))
  const otherToken = walletToken(algosdk.generateAccount())
  const wrongProof = await pub("GET", `/api/student/badge-requests?walletAddress=${JORDAN_S}`, undefined, otherToken)
  ok(wrongProof.status === 403, "student portal: GET with proof for a different wallet → 403", String(wrongProof.status))
  const verifiedJ = await api("POST", "/api/badge-requests/verify", { campusId: CID, requestHash: filed.data.requestHash })
  const mineV = await pub("GET", `/api/student/badge-requests?walletAddress=${JORDAN_S}`)
  ok(verifiedJ.status === 200 && mineV.data.requests.find((r) => r.requestHash === filed.data.requestHash)?.stage === "awaiting_approval", "student portal: after the campus verifies, the student sees awaiting approval")

  // --- 2. Stubbed issuance API (stateful) ----------------------------------------------
  const state = {
    issuances: [
      issuance(41, CID, H_SEALED, ALEX, MC, "sealed"),
      issuance(42, CID, H_JORDAN, JORDAN, MC, "seal_queued"),
    ],
    nextApprove: null, // { status, body } to force an error answer
    posts: [],
    treasuryAuth: { authorized: false, treasury: T_ADDR, message: PROMPT },
  }
  const student = (id, sid, walletMatches = true) => ({ id, studentId: sid, studentHash: "e".repeat(64), archived: false, walletMatches })
  const rowsNow = () => {
    const byHash = new Map(state.issuances.filter((i) => i.status !== "released").map((i) => [i.requestHash, i]))
    const view = (h) => {
      const i = byHash.get(h)
      return i ? { id: i.id, status: i.status, asaId: i.asaId, courseId: i.courseId, sessionAsa: i.sessionAsa, term: i.term, approvedAt: i.approvedAt } : null
    }
    const r = (id, h, wallet, st, verified, at) => ({
      id, requestHash: h, walletAddress: wallet, requestedAt: at, requestedBy: "admin@example.edu",
      walletVerifiedAt: verified ? "2026-12-01T17:00:00.000Z" : null, verifiedBy: verified ? "admin@example.edu" : null,
      hashVerified: false, student: st, issuance: view(h),
    })
    return [
      r(1, H_ALEX, ALEX, student(1, "DEMO-0001"), true, "2026-12-01T16:00:00.000Z"),
      r(2, H_JORDAN, JORDAN, student(2, "DEMO-0002"), true, "2026-12-01T16:01:00.000Z"),
      r(3, H_RILEY, RILEY, student(3, "DEMO-0003", false), true, "2026-12-01T16:02:00.000Z"),
      r(4, H_SEALED, ALEX, student(1, "DEMO-0001"), true, "2026-12-01T15:00:00.000Z"),
      r(5, H_SAM, SAM, student(4, "DEMO-0004"), false, "2026-12-01T16:03:00.000Z"),
    ]
  }
  const reply = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
  await page.route(/\/api\/badge-requests(\/|\?|$)/, async (route) => {
    const req = route.request()
    const u = new URL(req.url())
    const p = u.pathname
    if (req.method() === "GET" && p === "/api/badge-requests") {
      return reply(route, 200, { success: true, data: { campusId: CID, mcTokenAsaId: MC, requests: rowsNow(), issuances: state.issuances, treasuryAuth: state.treasuryAuth } })
    }
    const body = req.postData() ? JSON.parse(req.postData()) : null
    state.posts.push({ method: req.method(), path: p, body })
    if (req.method() === "POST" && p === "/api/badge-requests/approve") {
      if (state.nextApprove) {
        const f = state.nextApprove
        state.nextApprove = null
        return reply(route, f.status, { success: false, error: f.error, ...(f.extra || {}) })
      }
      // Alex already holds a sealed metaBADGE (frozen holding), so the server picks the clawback path.
      const rec = issuance(43, CID, body.requestHash, ALEX, MC, "seal_queued", { sessionAsa: body.sessionAsa, term: body.term, courseId: body.courseId }, "clawback")
      state.issuances.push(rec)
      return reply(route, 201, { success: true, data: { ...rec, unsignedTxns: ["QVhGRVI=", "QUZSWg=="] } })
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
  ok((await page.getByTestId("badge-request").count()) === 5, "queue lists the 5 recorded requests")
  const stat = async (id) => (await page.getByTestId(`stat-${id}`).innerText()).trim()
  ok((await stat("awaiting")) === "2" && (await stat("seal-queued")) === "1" && (await stat("sealed")) === "1" && (await stat("total")) === "5", "stats: 2 awaiting, 1 seal pending, 1 sealed metaBADGE, 5 total")
  ok(/Sealed metaBADGE/.test(await card(H_SEALED).innerText()) && /metaBADGE: 1 mC Token, ASA 773957514/.test(await card(H_SEALED).innerText()) && /chain-verified/.test(await card(H_SEALED).innerText()), "sealed request shows as a sealed metaBADGE (1 mC Token) with its seal txn")
  ok(/Seal pending: 1 mC Token, ASA 773957514/.test(await card(H_JORDAN).innerText()) && !/metaBADGE:/.test(await card(H_JORDAN).innerText()), "seal-pending request is not called a metaBADGE yet")
  ok(await card(H_RILEY).getByRole("button", { name: /Approve/ }).isDisabled(), "approve is disabled when the student's linked wallet changed since the request")
  ok((await card(H_SAM).getAttribute("data-stage")) === "unverified" && (await card(H_SAM).getByRole("button", { name: /Approve/ }).count()) === 0 && (await card(H_SAM).getByRole("button", { name: "Verify identity and wallet" }).count()) === 1, "an unverified request shows Verify, not Approve")
  ok((await card(H_SEALED).getByRole("button", { name: /Approve/ }).count()) === 0, "a sealed metaBADGE has no approve, release or delete action")

  // Without a Treasury sign-in, Approve and Record seal are disabled with the prompt; Verify is not.
  ok(await card(H_ALEX).getByRole("button", { name: "Approve…" }).isDisabled() && (await card(H_ALEX).getByRole("button", { name: "Approve…" }).getAttribute("title")) === PROMPT, "stub: no Treasury sign-in → Approve disabled, prompt on hover")
  ok(await card(H_JORDAN).getByRole("button", { name: "Record seal" }).isDisabled() && (await card(H_JORDAN).getByTestId("seal-treasury-prompt").innerText()).includes(PROMPT), "stub: no Treasury sign-in → Record seal disabled with the prompt")
  ok(!(await card(H_SAM).getByRole("button", { name: "Verify identity and wallet" }).isDisabled()), "stub: Verify identity and wallet stays available with Google only")
  state.treasuryAuth = { authorized: true, treasury: T_ADDR, message: null }
  await page.getByRole("button", { name: "Refresh" }).click()
  await page.getByTestId("treasury-auth-ok").waitFor()
  ok(!(await card(H_JORDAN).getByRole("button", { name: "Record seal" }).isDisabled()) && (await card(H_JORDAN).getByTestId("seal-treasury-prompt").count()) === 0, "stub: with a Treasury sign-in Record seal is enabled")

  // Approve: validation, then MainNet 409, not opted in 409, Treasury empty 409, algod 503, duplicate 409, success.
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
  const tMain = await tryApprove({ status: 409, error: "MainNet is not supported in this release. metaBADGE issuance is TestNet only; account recovery and reissue are pending next release." })
  ok(/MainNet is blocked \(409\)/.test(tMain) && /MainNet is not supported in this release/.test(tMain), "MainNet 409 shows \"MainNet is blocked (409)\" and the server message")
  const tOpt = await tryApprove({ status: 409, error: "The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again." })
  ok(/Not allowed right now \(409\)/.test(tOpt) && /has not opted in to mC Token \(ASA 773957514\)/.test(tOpt), "wallet not opted in 409 shows clearly")
  const tHold = await tryApprove({ status: 409, error: "The Treasury holds no mC Token (ASA 773957514) to send. Fund the Treasury, then approve again." })
  ok(/\(409\)/.test(tHold) && /holds no mC Token/.test(tHold), "Treasury holds no mC Token 409 shows clearly")
  const t503 = await tryApprove({ status: 503, error: "Algorand node unavailable: could not confirm the network is not MainNet. Nothing was saved; try again." })
  ok(/Algorand node unavailable \(503\)/.test(t503) && /Nothing was saved/.test(t503), "algod outage 503 shows \"Algorand node unavailable (503)\"")
  const tDup = await tryApprove({ status: 409, error: "Already approved: this badge request is waiting for its seal group to be signed. Record the seal, or release it before approving again.", extra: { status: "seal_queued", issuanceId: 99 } })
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
  const steps = await Promise.all([0, 1].map((i) => alex.getByTestId(`seal-step-${i}`).innerText()))
  ok(
    /^\[0\] axfer clawback-authority transfer 1 mC Token \(ASA 773957514\) to the student .* with the seal note/.test(steps[0]) && /^\[1\] afrz freeze the student holding of 773957514/.test(steps[1]) &&
      (await alex.getByTestId("seal-step-2").count()) === 0,
    "seal group shown in order: [0] axfer (clawback-authority transfer for a later metaBADGE) with the seal note, [1] afrz; no third step",
    steps.join(" | ")
  )
  ok((await alex.getByTestId("unsigned-txns").inputValue()).split("\n").length === 2, "the 2 unsigned transactions are shown for a human to sign (nothing signed or sent)")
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
  await jordan.getByRole("button", { name: /Release seal group/ }).click()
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
  ok(writes.length > 0 && writes.every((x) => x.method === "POST" && /^\/api\/badge-requests\/(approve|\d+\/(sealed|release))$/.test(x.path)), "every stubbed write went to approve, sealed or release", writes.map((x) => `${x.method} ${x.path}`).join(", "))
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
