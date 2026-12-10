#!/usr/bin/env node
// Checks for the Badge Requests Queue chain merge (lib/badge-chain-queue.ts,
// lib/badge-chain-reader.ts).
//
//   node scripts/badges/check-chain-queue.mjs
//       Unit checks: decode / merge / dedupe / fail-soft from fixtures. No network.
//
//   node scripts/badges/check-chain-queue.mjs --live --app <badgeAppId> [--expect <hash>,<hash>]
//       Reads the badge app on chain (algod + indexer; NEXT_PUBLIC_ALGOD_* /
//       NEXT_PUBLIC_INDEXER_* or public TestNet) and checks every expected hash
//       (full hash or prefix) comes back pending with a valid sender address.
//
// The badge app read here is only the legacy read-only chain view (/api/admin/badge-requests/chain).
// metaBADGE issuance does not use it: requests are recorded in the app database.
//
//   node scripts/badges/check-chain-queue.mjs --simulate
//       Unit checks plus the seal group offline: builds the unsigned group the Badge Manager
//       queues on approve ([0] axfer of 1 mC Token unit to the student with the seal note,
//       [1] afrz of the student holding) from lib/badge-issuance.ts with fake addresses, for both
//       transfer paths (plain axfer, and the Treasury clawback transfer used when the holding is
//       already frozen), and checks order, group id, roles, note and the MainNet refusal.
//       No network. Nothing is signed or sent.
//
//   ... --live --app <id> --simulate --student <address> [--asa 773957514] [--sender <treasury>] [--path axfer|clawback]
//       Dry run only: builds that same seal group for mC Token on TestNet and runs it through
//       algod simulate with allow-empty-signatures. The Treasury defaults to the asset's clawback
//       account; the path defaults to clawback when the student's holding is frozen. Nothing is
//       signed or sent. The student must already be opted in to mC Token.
//
// Example (TestNet; no app id is committed, take it from your .env.local):
//   node scripts/badges/check-chain-queue.mjs --live --app "$NEXT_PUBLIC_BADGE_APP_ID" \
//     --expect <hash-or-prefix>,<hash-or-prefix> --simulate --student <address>
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import ts from "typescript"
import algosdk from "algosdk"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const argv = process.argv.slice(2)

// --simulate imports lib/badge-issuance.ts, so it needs the tsx loader. Re-run this script once
// under `node --import tsx` (same arguments) when the loader is not active yet.
if (argv.includes("--simulate") && process.env.MC_CHAIN_QUEUE_TSX !== "1") {
  const res = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), ...argv], {
    stdio: "inherit",
    cwd: ROOT,
    env: { ...process.env, MC_CHAIN_QUEUE_TSX: "1" },
  })
  process.exit(res.status ?? 1)
}
const flag = (name) => argv.includes(name)
const opt = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

let failures = 0
const ok = (cond, label, detail = "") => {
  if (!cond) failures++
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? `  ${detail}` : ""}`)
}

// Transpile the TS libs into a temp dir (relative imports rewritten to .mjs).
async function loadLibs() {
  const dir = mkdtempSync(join(tmpdir(), "badge-queue-"))
  for (const name of ["badge-chain-queue", "badge-chain-reader", "algorand-network"]) {
    const src = readFileSync(join(ROOT, "lib", `${name}.ts`), "utf8")
    let js = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    }).outputText
    js = js.replace(/from\s+["']\.\/([\w-]+)["']/g, 'from "./$1.mjs"')
    writeFileSync(join(dir, `${name}.mjs`), js)
  }
  const q = await import(join(dir, "badge-chain-queue.mjs"))
  const r = await import(join(dir, "badge-chain-reader.mjs"))
  // --simulate uses the real seal group builder, lib/badge-issuance.ts (loaded through tsx; see below).
  const b = flag("--simulate") ? await import(pathToFileURL(join(ROOT, "lib", "badge-issuance.ts")).href) : null
  return { q, r, b }
}

const enc = new TextEncoder()
const b64 = (s) => Buffer.from(typeof s === "string" ? enc.encode(s) : s).toString("base64")
const bytesKV = (key, value) => ({ key: b64(key), value: { type: 1, bytes: b64(value), uint: 0 } })
const uintKV = (key, uint) => ({ key: b64(key), value: { type: 2, bytes: "", uint } })
// Fake, valid-checksum addresses. No real wallets in fixtures.
const fakeAddr = (n) => algosdk.encodeAddress(new Uint8Array(32).fill(n))
const appTxn = (id, sender, round, appId, args, roundTime = 1700000000 + round) => ({
  id,
  sender,
  "confirmed-round": round,
  "round-time": roundTime,
  "tx-type": "appl",
  "application-transaction": { "application-id": appId, "on-completion": "noop", "application-args": args.map((a) => b64(a)) },
})

async function unit({ q, r }) {
  const APP = 1234
  const H1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" // 48 hex chars, like mC Wallet
  const H2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  const H3 = "cccccccccccccccccccccccccccccccccccccccccccccccc"
  const STUDENT = fakeAddr(7)
  const OTHER = fakeAddr(9)

  const state = [
    bytesKV("contract_version", "2.0"),
    uintKV("total_requests", 3),
    uintKV("total_badges", 1),
    bytesKV("badge_request" + H1, H1),
    uintKV("timestamp" + H1, 1795720617),
    bytesKV("badge_request" + H2, H2),
    uintKV("timestamp" + H2, 1795720660),
    bytesKV("approved" + H2, "approved"),
    uintKV("approved_at" + H2, 1795720700),
    bytesKV("badge_request" + H3, H3),
    uintKV("timestamp" + H3, 1795720800),
    // meta badge keys must not become requests
    bytesKV("badge_data" + "meta1", "meta1"),
    uintKV("timestamp" + "meta1", 1795720900),
    // malformed: value does not equal the key suffix
    bytesKV("badge_request" + "zzz", "not-zzz"),
  ]

  // --- decode global state
  const decoded = q.decodeBadgeGlobalState(state)
  ok(decoded.size === 3, "decode: three requests from badge_request<hash> keys", `got ${decoded.size}`)
  ok(decoded.get(H1)?.requestedAt === 1795720617, "decode: timestamp<hash> uint is the request time")
  ok(decoded.get(H1)?.approved === false, "decode: no approved<hash> -> not approved")
  ok(decoded.get(H2)?.approved === true && decoded.get(H2)?.approvedAt === 1795720700, 'decode: approved<hash> = "approved" + approved_at<hash>')
  ok(!decoded.has("meta1") && !decoded.has("zzz"), "decode: meta badge keys and malformed keys ignored")
  ok(q.decodeBadgeGlobalState(undefined).size === 0 && q.decodeBadgeGlobalState([{ bad: 1 }]).size === 0, "decode: empty / junk state -> nothing")
  const binaryState = [{ key: b64(new Uint8Array([...enc.encode("badge_request"), 0, 1, 2])), value: { type: 1, bytes: b64(new Uint8Array([0, 1, 2])) } }]
  ok(q.decodeBadgeGlobalState(binaryState).size === 0, "decode: non-printable (raw byte) hash skipped, not shown garbled")

  // --- indexer
  const txns = [
    appTxn("TX_H1_FIRST", STUDENT, 100, APP, ["create_badge_request", H1]),
    appTxn("TX_H1_RESUBMIT", OTHER, 150, APP, ["create_badge_request", H1]),
    appTxn("TX_H2", STUDENT, 120, APP, ["create_badge_request", H2]),
    appTxn("TX_OTHER_APP", OTHER, 90, 999, ["create_badge_request", H3]),
    appTxn("TX_VERIFY", OTHER, 95, APP, ["verify_badge", H3]),
    appTxn("TX_3ARGS", OTHER, 96, APP, ["create_badge_request", H3, "x"]),
    { id: "TX_CREATE", sender: OTHER, "confirmed-round": 1, "application-transaction": { "application-id": 0, "on-completion": "noop", "application-args": [] } },
    { id: "TX_OUTER", sender: OTHER, "confirmed-round": 130, "round-time": 1, "inner-txns": [{ sender: fakeAddr(3), "application-transaction": { "application-id": APP, "on-completion": "noop", "application-args": [b64("create_badge_request"), b64(H3)] } }] },
  ]
  const byHash = q.decodeRequestTxns(txns, APP)
  ok(byHash.get(H1)?.sender === STUDENT && byHash.get(H1)?.txId === "TX_H1_FIRST" && byHash.get(H1)?.round === 100, "indexer: earliest create_badge_request wins on resubmit")
  ok(byHash.get(H2)?.round === 120, "indexer: sender/round/txid matched by hash in app arg 1")
  ok(byHash.get(H3)?.sender === fakeAddr(3) && byHash.get(H3)?.txId === "TX_OUTER", "indexer: inner app call found, carries parent txid; other apps / methods / arg counts ignored")

  const chain = q.buildChainRequests(state, txns, APP)
  ok(chain.length === 3 && chain[0].hash === H1 && chain[2].hash === H3, "build: chain requests oldest first")
  ok(chain.every((c) => c.sender), "build: every request has a sender from the indexer")
  const noIdx = q.buildChainRequests(state, [], APP)
  ok(noIdx.length === 3 && noIdx.every((c) => !c.sender), "build: indexer missing -> requests still listed, sender unknown")

  // --- merge / dedupe
  const local = [
    { id: "req_1", studentHash: "local-student", walletAddress: fakeAddr(5), courseName: "Local Only Course", requestDate: "2026-01-01T00:00:00.000Z", status: "pending" },
    { id: "req_2", studentHash: "s2", courseName: "Linked Course", status: "pending", onChainHash: H1, additionalInfo: "keep me" },
    { id: "req_2_dup", studentHash: "s2", courseName: "Dup", status: "pending", onChainHash: H1 },
  ]
  const merged = q.mergeBadgeQueue(local, chain)
  const by = (pred) => merged.filter(pred)
  ok(merged.length === 4, "merge: 3 local (1 dup) + 3 chain -> 4 entries", `got ${merged.length}`)
  const m1 = by((m) => m.id === "req_1")[0]
  ok(m1?.source === "local" && m1.status === "pending", "merge: local-only record stays local")
  const m2 = by((m) => m.onChainHash === H1)
  ok(m2.length === 1 && m2[0].id === "req_2" && m2[0].source === "both", "merge: deduped by hash, first local record kept, source both")
  ok(m2[0].courseName === "Linked Course" && m2[0].additionalInfo === "keep me" && m2[0].studentHash === "s2", "merge: local fields win")
  ok(m2[0].walletAddress === STUDENT && m2[0].onChainTxId === "TX_H1_FIRST" && m2[0].onChainRound === 100, "merge: chain fills wallet gap + on-chain fields")
  const m3 = by((m) => m.onChainHash === H2)[0]
  ok(m3?.source === "chain" && m3.id === "chain-" + H2 && m3.status === "approved" && m3.approvalDate, "merge: chain-only approved on chain -> approved")
  const m4 = by((m) => m.onChainHash === H3)[0]
  ok(m4?.source === "chain" && m4.status === "pending" && m4.walletAddress === fakeAddr(3) && m4.requestDate === new Date(1795720800000).toISOString(), "merge: chain-only -> pending, sender + date from chain")

  const statusCases = q.mergeBadgeQueue(
    [
      { id: "a", status: "approved", onChainHash: H1 },
      { id: "chain-" + H2, status: "pending" },
      { id: "c", status: "rejected", onChainHash: H3 },
    ],
    chain,
  )
  ok(statusCases.find((m) => m.id === "a")?.status === "approved", "status: approved locally, pending on chain -> approved")
  ok(statusCases.find((m) => m.id === "chain-" + H2)?.status === "approved" && statusCases.find((m) => m.id === "chain-" + H2)?.source === "both", "status: chain-<hash> record (made at approve) matches; approved on chain -> approved")
  ok(statusCases.find((m) => m.id === "c")?.status === "rejected", "status: rejected locally, not approved on chain -> rejected")
  ok(q.mergeBadgeQueue([{ id: H3, status: "pending", courseName: "Id is hash" }], chain).filter((m) => m.onChainHash === H3).length === 1, "merge: local record whose id is the hash dedupes too")

  // --- "not yet approved on chain" label
  const lo = q.isApprovedLocallyOnly
  ok(lo({ status: "approved", source: "both", onChainApproved: false }) === true, "label: approved locally, chain not approved -> label shown")
  ok(lo({ status: "approved", source: "chain", onChainApproved: undefined }) === true, "label: chain-only row approved locally -> label shown")
  ok(lo({ status: "approved", source: "both", onChainApproved: true }) === false, "label: approved on chain -> no label")
  ok(lo({ status: "approved", source: "local" }) === false && lo({ status: "pending", source: "both", onChainApproved: false }) === false && lo(null) === false, "label: local-only, pending or missing rows -> no label")
  ok(q.mergeBadgeQueue(null, null).length === 0 && q.mergeBadgeQueue([null, 5], []).length === 0, "merge: null / junk input -> empty, no throw")

  // --- approve args
  const args = q.approveBadgeRequestArgs(H1)
  ok(Buffer.from(args[0]).toString() === "approve_badge_request" && Buffer.from(args[1]).toString() === H1 && args.length === 2, "approve: args are [\"approve_badge_request\", <hash as text>]")

  // --- reader fail-soft (mock fetch)
  const ep = { algod: { base: "http://algod.test", token: "", tokenHeader: "X" }, indexer: { base: "http://idx.test", token: "", tokenHeader: "Y" } }
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })
  const mock = (routes) => async (url) => {
    for (const [prefix, handler] of routes) if (url.startsWith(prefix)) return handler(url)
    throw new Error("unexpected " + url)
  }
  const noId = await r.readChainBadgeRequests(undefined, { endpoints: ep, fetchImpl: mock([]) })
  ok(noId.requests.length === 0 && /NEXT_PUBLIC_BADGE_APP_ID/.test(noId.notices[0] ?? ""), "reader: app id unset -> no requests + notice, no fetch")
  const algodDown = await r.readChainBadgeRequests(APP, { endpoints: ep, fetchImpl: mock([["http://algod.test", () => { throw new Error("ECONNREFUSED") }]]) })
  ok(algodDown.requests.length === 0 && /could not be loaded/.test(algodDown.notices[0] ?? "") && !/ECONNREFUSED/.test(algodDown.notices.join(" ")), "reader: algod down -> generic notice, no throw, no raw error")
  ok(algodDown.notices[0] === r.CHAIN_UNAVAILABLE_NOTICE && !/local requests/i.test(algodDown.notices.join(" ")) && /no requests are listed/.test(algodDown.notices[0]), "reader: algod-down notice is accurate (no requests listed; does not claim local requests are shown)")
  const algod500 = await r.readChainBadgeRequests(APP, { endpoints: ep, fetchImpl: mock([["http://algod.test", () => json({}, 500)]]) })
  ok(algod500.requests.length === 0 && /could not be loaded/.test(algod500.notices[0] ?? "") && !/HTTP 500/.test(algod500.notices.join(" ")), "reader: algod HTTP 500 -> generic notice, no raw error")
  const idxDown = await r.readChainBadgeRequests(APP, {
    endpoints: ep,
    fetchImpl: mock([
      ["http://algod.test", () => json({ params: { "global-state": state } })],
      ["http://idx.test", () => json({}, 503)],
    ]),
  })
  ok(idxDown.requests.length === 3 && idxDown.requests.every((x) => !x.sender) && /unavailable/.test(idxDown.notices.join(" ")) && !/HTTP 503/.test(idxDown.notices.join(" ")), "reader: indexer down -> requests without sender + generic notice, no raw error")
  let pages = 0
  const happy = await r.readChainBadgeRequests(APP, {
    endpoints: ep,
    fetchImpl: mock([
      ["http://algod.test/v2/applications/1234", () => json({ params: { "global-state": state } })],
      ["http://idx.test/v2/transactions?", (url) => { pages++; return json({ transactions: txns }) }],
    ]),
  })
  ok(happy.requests.length === 3 && happy.requests.every((x) => x.sender) && happy.notices.length === 0 && pages === 1, "reader: happy path, one indexer page, no notices")
}

async function live({ q, r, b }) {
  const appId = Number.parseInt(opt("--app") || process.env.NEXT_PUBLIC_BADGE_APP_ID || "", 10)
  if (!Number.isFinite(appId) || appId <= 0) {
    ok(false, "live: pass --app <badgeAppId> or set NEXT_PUBLIC_BADGE_APP_ID")
    return
  }
  const eps = r.chainEndpoints()
  console.log(`live: app ${appId}  algod ${eps.algod.base}  indexer ${eps.indexer.base}`)
  const result = await r.readChainBadgeRequests(appId)
  ok(result.notices.length === 0, "live: no notices", result.notices.join(" | "))
  const queue = q.mergeBadgeQueue([], result.requests)
  for (const e of queue) {
    console.log(
      `      ${e.onChainHash}  status=${e.status}  source=${e.source}  sender=${e.onChainSender ?? "?"}  round=${e.onChainRound ?? "?"}  txid=${e.onChainTxId ?? "?"}  requested=${e.requestDate ?? "?"}`,
    )
  }
  const expected = (opt("--expect") || "").split(",").map((s) => s.trim()).filter(Boolean)
  for (const want of expected) {
    const hit = queue.filter((e) => e.onChainHash === want || e.onChainHash?.startsWith(want))
    ok(hit.length === 1, `live: ${want} found exactly once`, hit[0] && hit[0].onChainHash !== want ? `(full hash ${hit[0].onChainHash})` : "")
    if (hit[0]) {
      ok(hit[0].status === "pending", `live: ${want.slice(0, 12)}… pending`, `status=${hit[0].status}`)
      ok(!!hit[0].onChainSender && algosdk.isValidAddress(hit[0].onChainSender), `live: ${want.slice(0, 12)}… has a valid sender address`, hit[0].onChainSender ?? "")
    }
  }
  if (flag("--simulate")) await simulateLive({ q, r, b }, queue)
}

// TestNet genesis (public, not a secret) and MainNet's, for the offline group checks.
const TESTNET_PARAMS = {
  flatFee: true,
  fee: 1000n,
  minFee: 1000n,
  firstValid: 1000n,
  lastValid: 2000n,
  genesisID: "testnet-v1.0",
  genesisHash: Buffer.from("SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=", "base64"),
}

function sampleSeal(b, { issuer, student, assetId, requestHash, path = "axfer" }) {
  const { json } = b.buildArc69Note({
    institutionId: "demo",
    courseCode: "CS101",
    courseName: "Intro to Programming",
    term: "Fall 2026",
    requestHash,
    studentHash: "e".repeat(64),
    sessionAsa: 880001,
    slo: ["Write programs"],
  })
  return { json, group: b.buildUnsignedSealGroup({ issuer, student, assetId, noteJson: json, network: "testnet", path }) }
}

/** Offline: the seal group from lib/badge-issuance.ts, exactly as approve queues it. No network. */
function simulateOffline({ b }) {
  const issuer = fakeAddr(21)
  const student = fakeAddr(22)
  const assetId = b.MC_TOKEN_ASA_ID
  ok(assetId === 773957514, "simulate: metaBADGES are units of mC Token (ASA 773957514)")
  for (const path of ["axfer", "clawback"]) {
    const { json, group } = sampleSeal(b, { issuer, student, assetId, requestHash: "a".repeat(48), path })
    ok(group.atomic === true && group.signed === false && group.network === "testnet" && group.transferPath === path, `simulate (${path}): seal group is one unsigned atomic TestNet group`)
    ok(group.steps.map((x) => x.type).join(",") === "axfer,afrz", `simulate (${path}): steps in order axfer, afrz`, group.steps.map((x) => x.type).join(","))
    const txns = b.sealTxns(group, TESTNET_PARAMS)
    ok(txns.length === 2, `simulate (${path}): two algosdk transactions`)
    const gid = txns[0].group ? Buffer.from(txns[0].group).toString("base64") : ""
    ok(!!gid && txns.every((t) => t.group && Buffer.from(t.group).toString("base64") === gid), `simulate (${path}): one group id across both`)
    ok(txns.map((t) => t.type).join(",") === "axfer,afrz", `simulate (${path}): algosdk types axfer, afrz (no acfg)`, txns.map((t) => t.type).join(","))
    ok(txns.every((t) => t.sender.toString() === issuer), `simulate (${path}): every transaction is sent by the Treasury`)
    const [xfer, frz] = txns
    const t = xfer.assetTransfer
    ok(Number(t.assetIndex) === assetId && Number(t.amount) === 1 && t.receiver.toString() === student, `simulate (${path}): [0] axfer moves 1 mC Token unit to the student`)
    if (path === "axfer") ok(!t.assetSender, "simulate (axfer): [0] is a plain transfer (no assetSender)")
    else ok(t.assetSender?.toString() === issuer, "simulate (clawback): [0] is a clawback-authority transfer from the Treasury's own holding (assetSender = Treasury)")
    const note = new TextDecoder().decode(xfer.note)
    const parsed = JSON.parse(note)
    ok(note === json && parsed.standard === "arc69" && parsed.properties.session_asa === 880001 && Array.isArray(parsed.properties.slo), `simulate (${path}): [0] axfer note is the seal note (session_asa, SLOs)`)
    ok(!note.includes("class" + "_asa"), `simulate (${path}): seal note uses session_asa, not the old name`)
    ok(Number(frz.assetFreeze.assetIndex) === assetId && frz.assetFreeze.freezeAccount.toString() === student && frz.assetFreeze.frozen === true, `simulate (${path}): [1] afrz freezes the student holding`)
    ok(txns.every((t) => !t.type.startsWith("appl")), `simulate (${path}): no app call`)
    const encoded = b.encodeUnsigned(txns)
    const decoded = encoded.map((e) => algosdk.decodeUnsignedTransaction(Buffer.from(e, "base64")))
    ok(decoded.length === 2 && decoded.every((t, i) => t.txID() === txns[i].txID()), `simulate (${path}): base64 unsigned txns decode back to the same transactions (no signatures)`)
    let mainnetRefused = false
    try {
      b.sealTxns(group, { ...TESTNET_PARAMS, genesisID: "mainnet-v1.0", genesisHash: Buffer.from("wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "base64") })
    } catch (e) {
      mainnetRefused = e?.status === 409
    }
    ok(mainnetRefused, `simulate (${path}): MainNet params are refused (409); MainNet is not supported in this release`)
    let mainnetGroup = false
    try {
      b.buildUnsignedSealGroup({ issuer, student, assetId, noteJson: json, network: "mainnet", path })
    } catch (e) {
      mainnetGroup = e?.status === 409
    }
    ok(mainnetGroup, `simulate (${path}): a MainNet seal group cannot be built (409)`)
  }
}

/** Live dry run: the same seal group for mC Token on TestNet, through algod simulate. Never signs or sends. */
async function simulateLive({ r, b }, queue) {
  const asaId = Number.parseInt(opt("--asa") || String(b.MC_TOKEN_ASA_ID), 10)
  const student = opt("--student")
  if (!Number.isFinite(asaId) || asaId <= 0 || !student || !algosdk.isValidAddress(student)) {
    ok(false, "simulate: pass --student <address opted in to mC Token> (and optionally --asa)")
    return
  }
  const ep = r.chainEndpoints()
  const algod = new algosdk.Algodv2(ep.algod.token, ep.algod.base, "")
  const asset = await algod.getAssetByID(asaId).do()
  const issuer = opt("--sender") || asset.params.clawback?.toString()
  ok(!!issuer && algosdk.isValidAddress(issuer), "simulate: Treasury (asset clawback account) known", issuer ?? "")
  if (!issuer) return
  let path = opt("--path")
  if (path !== "axfer" && path !== "clawback") {
    const holding = await algod.accountAssetInformation(student, asaId).do().catch(() => null)
    path = holding?.assetHolding?.isFrozen ? "clawback" : "axfer"
  }
  const sp = await algod.getTransactionParams().do()
  const pending = queue.find((e) => e.status === "pending")
  const requestHash = pending?.onChainHash && /^[0-9a-f]{16,128}$/.test(pending.onChainHash) ? pending.onChainHash : "a".repeat(48)
  const { group } = sampleSeal(b, { issuer, student, assetId: asaId, requestHash, path })
  // Round-trip through the base64 the API returns, so simulate gets exactly what a wallet would
  // (and this script's algosdk instance, not the tsx-loaded one).
  const txns = b.encodeUnsigned(b.sealTxns(group, sp)).map((e) => algosdk.decodeUnsignedTransaction(Buffer.from(e, "base64")))
  const req = new algosdk.modelsv2.SimulateRequest({
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: txns.map((txn) => new algosdk.SignedTransaction({ txn })) })],
    allowEmptySignatures: true,
  })
  const res = await algod.simulateTransactions(req).do()
  const g = res.txnGroups[0]
  const failed = !!g.failureMessage
  console.log(`SIM   seal group [axfer (${path}), afrz] asa=${asaId} treasury=${issuer} student=${student}\n      ${failed ? `fails at ${JSON.stringify(g.failedAt ?? null)}: ${g.failureMessage}` : "passes"}`)
  ok(!failed, "simulate: the seal group would pass on chain (dry run, unsigned)", g.failureMessage ?? "")
}

const libs = await loadLibs()
if (flag("--live")) await live(libs)
else {
  await unit(libs)
  if (flag("--simulate")) simulateOffline(libs)
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
