# metaCAMPUS — Demo Repository

**Purpose**  
Public reference implementation for metaCAMPUS: decentralized academic credentials and transcripts on Algorand. This repo is the **working demo / pilot sandbox**, not the entire product surface and not a commitment to a single hosted multi-tenant platform.

---

## Architecture (current)

metaCAMPUS is **not** one monolithic web delivery. Hosted builds and deploys run as **multiple Vercel projects** (and, where needed, separate infra). How any institution elects to deploy is **case by case**.

| Layer | Role | Typical deploy |
|--------|------|----------------|
| **Marketing** (`metacampus-org/metacampus-on-algorand`) | Story, trust, navigation | Separate Vercel project |
| **Reference app** (this repo) | Demo, pilot sandbox, eat-your-own-dogfood | Separate Vercel project |
| **Institution sandboxes** | Per-university / registrar instances | Their choice: fork, white-label, or own cloud |
| **On-chain** | Badges, transcript hashes, roles | Algorand — shared truth, independent of any web host |

Without a paying pilot customer, **paid platform plans and a single shared web infra stack are not justified**. University administrators will often prefer to **build and run their own sandboxes**. That is expected.

### Where the value is

The durable product is **what is in the badge** — not the marketing site and not a particular admin UI.

- Branded token prices can move with any marketplace.
- The **business model is credential issuance** (issuance events), not hosting everyone’s frontend.
- Illustrative fee sketch (not a live price list): on the order of **$2 bachelor’s / $5 master’s / $10 doctoral** per issuance path, subject to pilot terms and on-chain fee hooks (e.g. x402 / USDC).

Web apps (this demo, marketing, future issuer tools) are **clients** of an issuance contract: schema, mint authority (university role), verification without trusting a single host, and optional fee collection.

### Related components (ecosystem)

Not all of these live in this repository; they describe the wider stack:

1. metaCAMPUS EQ2 smart-contract application (roles, university assignment)
2. Credential / badge semantics (schema, hash, ASA / ARC paths)
3. Key management and node access patterns (e.g. Intermezzo-related work where applicable)
4. Authentication (wallet-first; server-side checks in this demo)
5. Optional facilitator / verify routes for paid verification

Institutions that participate in DAO-style governance may run their own Algorand node (AVM-compatible algod); that is **not** a microservice of this web app.

---

## What this repo is (and is not)

| This repo **is** | This repo **is not** |
|------------------|----------------------|
| A reference Next.js + Algorand demo (mC Wallet is the wallet going forward) | The only way to issue credentials |
| A place to harden API auth, storage, and flows | A mandatory multi-tenant SaaS for all universities |
| Dogfood for pilots and internal SCRUM | A substitute for the on-chain badge standard |

Deployments: prefer **Vercel (or equivalent) per project**. Older notes about a single AWS host / EKS multi-tenant pipeline remain optional long-term packaging, not a prerequisite for pilots.

---

## License

This repository uses the **X Community License** (Texas law; exclusive venue **Tarrant County, Texas**). See `LICENSE`.

Marketing and other org repos may use different terms. The DAO has **no separate licensable product surface** beyond what each repo declares.

---

## Security

See `RISK.md` and `SECURITY.md`. Phase 1–2 work on this demo includes locked storage endpoints, super-admin checks on privileged APIs, rate limiting, and a wallet challenge / session foundation. Production pilots should still rotate admin keys, set strong secrets (`STORAGE_INTERNAL_KEY`, `AUTH_SESSION_SECRET`), and treat SQLite as demo-only.

---

## Local TestNet emulation (institution side)

To run a local AVM that emulates TestNet for the five demo campuses, see `localnet/README.md`. Start AlgoKit LocalNet, copy `.env.localnet.example` to `.env.local`, then run `npm run localnet:deploy`. The app still defaults to public TestNet when those env vars are unset. Do not use `public/deploy.html` for LocalNet (it is hardcoded to TestNet).

The official TestNet auth and badge apps are deployed and managed by metaCAMPUS.

---

## Admin sign-in and the path to Institutional SSO

The admin areas of this demo (University Admin and Super Admin) are open only to signed-in, approved administrators. Today the demo uses a Google sign-in limited to approved accounts. That is a stopgap for the pilot, not the long-term design.

Access is scoped per campus. University admins only see the campuses listed for them in `ADMIN_CAMPUS_SCOPES` (a campus id or code). Super admin access comes only from an explicit `SUPER_ADMIN_EMAIL_ALLOWLIST`; if that list is empty, nobody is a super admin. A university admin with no scope entry cannot access any campus. Only a super admin can create a campus. Scopes are re-read from the environment on every request.

The direction is **Institutional SSO**: administrators sign in with their own university's identity provider, so access follows the institution's own accounts, roles and offboarding. The **mC Badge Manager App** is the surface where that authentication will live. It is the one official place where institutions sign in, manage their campuses, courses and students, and review and issue metaBADGES.

Issuer authority stays on chain. Only institutions registered by metaCAMPUS on the official metaCAMPUS apps can issue metaBADGES, whichever web front end is used. Badges issued anywhere else are not metaCAMPUS credentials.

This section will be expanded as Institutional SSO is rolled out with pilot institutions.

### Campuses, departments and courses (University Admin)

Signed-in admins manage the academic catalog at `/university-admin/academics` (**Campuses & Courses** on the dashboard). It has tabs for campuses, departments (per campus) and courses (per department), with add, edit, archive and restore.

The catalog is a `CatalogStore` (`lib/storage/`). Locally it uses SQLite (`SQLITE_DB_PATH` or `data/metacampus.db`, foreign keys on). If `DATABASE_URL` is set, the catalog, student, badge-issuance, blank mC Token, university sign-up and transcript stores use Postgres (Neon, via `@neondatabase/serverless`; Node 24, per `engines.node` `24.x`, lazy connect). The Postgres schema (`lib/storage/postgres-schema.ts`) is version 6, with idempotent `CREATE ... IF NOT EXISTS` DDL and a `schema_version` table, and is created on first use. Set `DATABASE_URL` only in the hosting environment, never in git. The same store checks run on an embedded Postgres with `node scripts/admin/check-postgres-stores.mjs` (PGlite, in memory, no network). Case-insensitive uniques differ slightly: Postgres `lower()` also folds non-ASCII letters (for example `É`/`é`), while SQLite `NOCASE` folds ASCII only; Student IDs are ASCII-only, so they are unaffected. The Neon pool gives up connecting after 5 s (`connectionTimeoutMillis`), so an unresponsive host returns the generic `500` quickly. **Known gap:** `/api/storage/save` and `/api/storage/load` still read and write a local `data/storage.json` file (save returns `503` when `DEMO_READ_ONLY=true`) and are not part of the Postgres stores; legacy `localStorage` data is not migrated either. Catalog, student and `/api/treasury/*` writes (seeds and blank mC Tokens) stay available even when `DEMO_READ_ONLY=true`. `POST` on approve, sealed and release returns `503`.

**Tables:**

| Table | Columns | Unique (active rows only) |
| --- | --- | --- |
| `campuses` | `id`, `name`, `code`, `location`, `createdAt`, `updatedAt`, `archivedAt` | `code`, `name` (case-insensitive). Archived names and codes may be reused. |
| `departments` | `id`, `campusId` → `campuses.id`, `name`, `code`, timestamps, `archivedAt` | `code` and `name` within a campus, among active rows |
| `courses` | `id`, `departmentId` → `departments.id`, `name`, `code`, `credits` (0–60, optional), `description`, timestamps, `archivedAt` | `code` within a department, among active rows |

**Migration.** `lib/academic-structure.ts` records schema version 4 in SQLite `PRAGMA user_version` (this does not change). It creates the academic tables with `CREATE TABLE IF NOT EXISTS`, adds `archivedAt` if it is missing, keeps unique name/code indexes only on active rows (`WHERE archivedAt IS NULL`), and creates the `students` and `treasury_seeds` tables. It runs whenever the database is opened (`lib/sqlite-service.ts`, `lib/db-init.ts`) and does not touch `transcripts` or `university_signups`. Those SQLite tables are created by `ensureUniversitySqliteSchema` in `lib/university-records.ts`. On Postgres, `lib/storage/postgres-schema.ts` records `schema_version` 6 (versions 4 through 6 cover the catalog stores, then sign-ups and transcripts, then the pending-email unique index).

**Archive, not delete.** Campuses, departments and courses are never deleted; `DELETE` returns `405` and the store has no delete method. Lists hide archived rows unless `includeArchived=true`. `GET` by id still returns an archived row. Archiving a campus also archives its unarchived departments and their unarchived courses; archiving a department archives its unarchived courses. Unarchive does not cascade: restore the parent first, then the children. You cannot add a child under an archived parent. Archived records are read-only: `PATCH`/`PUT` returns `409` until the row is unarchived. Foreign keys are `ON DELETE RESTRICT`.

**APIs** (all require a signed-in, campus-scoped admin session):

| Method | Path | Notes |
| --- | --- | --- |
| `GET`, `POST` | `/api/admin/campuses` | list / create; `?includeArchived=true` |
| `GET`, `PATCH`/`PUT` | `/api/admin/campuses/:id` | |
| `POST` | `/api/admin/campuses/:id/archive` and `.../unarchive` | |
| `GET`, `POST` | `/api/admin/departments` | `?campusId=` and `?includeArchived=` |
| `GET`, `PATCH`/`PUT` | `/api/admin/departments/:id` | |
| `POST` | `/api/admin/departments/:id/archive` and `.../unarchive` | |
| `GET`, `POST` | `/api/admin/courses` | `?departmentId=` and `?includeArchived=` |
| `GET`, `PATCH`/`PUT` | `/api/admin/courses/:id` | |
| `POST` | `/api/admin/courses/:id/archive` and `.../unarchive` | |

Status codes: `200` read/update/archive, `201` create, `400` bad input or bad id, `401` no valid admin session, `403` outside the admin's campus scope, `404` unknown id (including a missing parent `campusId`/`departmentId`), `405` `DELETE` (not offered; archive instead), `409` a duplicate active code/name or an archive rule (for example adding a department to an archived campus, or editing an archived row).

Tests: `node --import tsx scripts/admin/check-catalog-store.ts` (store, migration, factory, read-only exceptions) and `node --import tsx scripts/admin/check-students.ts` (student records, treasury seed queue, campus scoping). After `npm run build`, `OLD_DB=/path/to/old.db node scripts/admin/e2e-academics.mjs`. To make an old-schema database from scratch (as at `eaad502a`, with two fake rows), run `node scripts/fixtures/build-old-db.mjs /tmp/old.db`; never commit a `.db` file. (OLD_DB is optional; the script copies it, never edits it, and checks the migration, the 401 guard, list/add/edit/archive, student import/link, campus-scoped 403s, and the 405 on DELETE).

### University sign-ups and transcripts

Sign-ups and transcripts go through `getUniversityStore()` (`lib/university-records.ts`). With `DATABASE_URL` set they use the same Neon Postgres adapter (lazy connect, 5 s timeout); otherwise they use SQLite. The five routes are `/api/university-signup`, `/api/university-signups`, `/api/approve-university`, `/api/reject-university` and `/api/update-transcript`; their responses are unchanged, except the generic database-error body, which is now "Failed to create signup request". When `DEMO_READ_ONLY=true`, a sign-up is email-only (no row is written).

A partial unique index on `lower(contactEmail) WHERE status='pending'` means a second pending sign-up for the same email returns `409` with `existingRequestId`, and that loser sends no email. After an approve or a reject, a new pending sign-up for the same email is allowed.

A Neon database at schema version 5 migrates to version 6 on first use. The same fail-loud check runs on SQLite when creating the unique index: the index is not created, nothing is deleted, only the row ids are named, and `user_version` stays 4. If duplicate pending rows already exist, the check fails loudly, deletes nothing, and names only the row ids (no emails). While those rows exist, the whole database-backed app returns a generic `500` (catalog included). After the rows are fixed by hand, the next request succeeds; no restart is needed.

If an older local SQLite database already has real sign-ups or transcripts, copy them into Postgres with `scripts/admin/import-university-records.ts` **before** the app writes to Postgres. This only matters for an old SQLite file with real data; a fresh Postgres database does not need it. The script reads `DATABASE_URL` and `SQLITE_DB_PATH` from the environment and never prints them. `--dry-run` is fully read-only: it creates no schema, reports would-create tables, and lists duplicate pending sets by row id. A real import refuses to run while those duplicates exist. Same-id rows with identical contents are skipped; rows with different contents are reported as conflicts by field name and are not overwritten. The exit code is non-zero on problems.

Tests: `node --import tsx scripts/admin/check-university-records.ts` and `node --import tsx scripts/admin/check-signup-concurrency.ts` (SQLite by default; `TEST_DB=pglite` for embedded Postgres; `PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres` for a local Postgres — the URL must point at localhost; the check creates and drops its own throwaway database and never reads `DATABASE_URL`). `check-postgres-stores.mjs` also runs the university-records checks. The concurrency script can hit a running `next start` with `BASE_URL`; set `TRUST_PROXY_HEADERS=true` or `VERCEL=1` so the `/api` rate limit does not share one bucket.

Pointing a hosted deploy at Postgres (setting `DATABASE_URL` in the hosting environment, for example Vercel with Neon) is a deploy-time step. This repo does not ship a connection string.

### Student records (University Admin)

Signed-in admins manage SIS student records at `/university-admin/students` (**Student records** on the dashboard). Students are archived, never deleted; `DELETE` returns `405`.

Badge Manager does not generate a student hash. The hash comes from mC Wallet. Badge Manager only links the SIS record and Student ID to that hash and the student's Algorand address. A hash must not equal the Student ID, and for Student IDs of four or more characters it must not contain the Student ID either. The same wallet or hash may be linked on more than one campus. Archived Student IDs are never reused.

`POST /api/students/import` accepts SIS JSON (`{ campusId, rows }` or `{ campusId, students }`) or CSV (`text/csv` with a `campusId` query parameter; the header must include `studentId` or `student_id`, and `name` is optional). At most 500 rows per request. Import is idempotent per campus and Student ID (created, updated, unchanged, or error per row).

Optional `STUDENT_ID_VERIFY` is off by default. When set to `true`, badge requests whose sender wallet is not linked to an active (non-archived) student are hidden from the approval queue. It is a filter only: it does not write on chain and does not change a badge after issue.

**APIs** (signed-in, campus-scoped admin session):

| Method | Path | Notes |
| --- | --- | --- |
| `GET`, `POST` | `/api/students` | list / create one record; `?campusId=` and `?includeArchived=true` |
| `POST` | `/api/students/import` | SIS JSON or CSV, max 500 rows |
| `GET` | `/api/students/:id` | includes archived records |
| `POST` | `/api/students/:id/link` | link the mC Wallet hash and Algorand address |
| `POST` | `/api/students/:id/archive` and `.../unarchive` | |

You cannot add or import students under an archived campus, link an archived student, or unarchive a student while their campus is archived.

### Campus Treasury (University Admin)

The Campus Treasury page is `/university-admin/treasury` (**Campus Treasury** on the dashboard). This sprint, the Treasury is the issuer wallet.

`GET /api/treasury` (`?campusId=`) returns read-only ALGO and mC Token balances, the unsigned seed queue, and off-chain seed history. `POST /api/treasury/seeds` queues an unsigned payment only (`{ campusId, studentId }`). A human signs and sends every payment in their wallet; the app never signs or sends, and it does not hold Treasury keys.

The seed amount is server-configured (`TREASURY_SEED_ALGO`, default 1.0 ALGO, inclusive cap 100 ALGO). The server ignores any amount sent by the client. The payment note is always `mcseed/1` (no Student ID or other personal data). One seed is allowed per student hash per campus.

Set the Treasury address with `CAMPUS_TREASURY_ADDRESSES` or `NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS`. The TestNet mC Token ASA id `773957514` may be set with `NEXT_PUBLIC_MC_TOKEN_ASA_ID`; if it is unset, the page shows "not configured". Chain lookup failures return a generic message to the client; raw algod errors are not forwarded.

The Treasury also pre-mints **blank mC Tokens** for issuance (see below). Those pool APIs are separate from the mC Token balance shown on this page.

### Blank mC Tokens

A blank mC Token is a 1-of-1 ASA the Treasury mints ahead of time and holds in a pool: total 1, decimals 0, default-frozen false, reserve empty, no note, TestNet names `mC Token` / `mCT`. It carries no metadata. It is called a **metaBADGE** only after a seal is recorded. Each blank mC Token adds **0.1 ALGO** to the Treasury's minimum balance. The mint-plan cap is 20. Pool rows are never deleted; status is `available`, `reserved` or `sealed`.

Nothing is signed or sent here. A human signs the creates with the issuer (Treasury) wallet, then records each new ASA id.

**APIs** (signed-in, campus-scoped admin session):

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/api/treasury/blank-mc-tokens/mint-plan` | Body `{ campusId, count }`. `count` must be a JSON integer from 1 to 20 (the string `"3"` is `400`). Stores nothing. Returns unsigned `acfg` create transactions when algod is reachable; if algod is unreachable, `unsignedTxns` is null and the response includes a notice. |
| `POST` | `/api/treasury/blank-mc-tokens` | Body `{ campusId, asaId }`. Records a minted blank mC Token in the pool (`201`). |
| `GET` | `/api/treasury/blank-mc-tokens?campusId=` | Lists the pool with counts (`available`, `reserved`, `sealed`). |

Recording checks the ASA on chain when algod is reachable: creator, manager, freeze and clawback must be the Treasury, the Treasury must hold it, it must not be default-frozen, reserve must be empty, and it must not already carry a note. A default-frozen token, a reserve that is already set, an ASA `404` from a reachable algod, or a missing Treasury holding each return `409` and store nothing. If algod is unreachable (network error, timeout or 5xx), the token is recorded as not chain-verified. A MainNet configured name or MainNet algod genesis (id or hash) returns `409` and stores nothing; if params cannot be read, `503` and nothing is stored. `DELETE` returns `405`.

Because these routes live under `/api/treasury`, they stay writable when `DEMO_READ_ONLY=true` (unlike approve, sealed and release).

### Badge requests and issuance (University Admin)

Issuance is **TestNet only**. The app never signs or sends. Terminology: a course is taught as one or more **sessions** per term (never "class"); `sessionAsa` / `session_asa` is the ASA id of that session's SLO text. Say **blank mC Token** for a pool asset; say **metaBADGE** only once it is sealed.

The `/university-admin` dashboard uses the issuance APIs below (`lib/issuance-client.ts`): pick a campus, approve a request (course, term, session ASA id, SLOs), show the unsigned seal group ([0] `acfg` with the ARC-69 note, [1] `axfer` to the student, [2] `afrz`) for a human to sign in the Treasury wallet, record the signed group's transaction id, or release the reserved blank mC Token. Errors show as alerts with their status: `409` for MainNet, a rule refusal ("Not allowed right now"), or a duplicate approve (the response includes `issuanceId` and `status`), and `503` when algod is down or the app is in the read-only demo. It no longer uses the older local-storage queue or approve flow.

**List.** `GET /api/badge-requests?campusId=` returns on-chain requests from the official metaCAMPUS badge app, with the linked student on this campus and any active (non-released) issuance. With `STUDENT_ID_VERIFY=true`, unlinked requesters are hidden. Loading the list sends no transactions and writes nothing. Notices are generic; raw algod or indexer errors go to the server log only.

**Approve.** `POST /api/badge-requests/approve` body: `{ campusId, requestHash, courseId, term, sessionAsa, slo?, courseObject? }`. It first checks the configured network, then fetches algod params and runs the MainNet genesis check, before it reads the chain or writes a row. MainNet (configured name, or algod genesis-id starting with `mainnet`, or the official MainNet genesis hash) returns `409`. If algod is down, `503`. In both cases nothing is stored and no token is reserved.

On success it reserves **one** available blank mC Token for that campus and issuer (`409` if the pool is empty) and queues **one unsigned atomic group**, all sent by the Treasury, in this order:

1. `acfg` — reconfigure the reserved ASA with the ARC-69 seal note (does not create a new token; reserve stays empty).
2. `axfer` — transfer 1 to the student (the student must already be opted in).
3. `afrz` — freeze the student's holding (`frozen=true`).

Concurrent approvals never reserve the same token. SQLite holds a write lock for the transaction. On Postgres, approve takes a `pg_advisory_xact_lock` on the campus and request hash and re-checks for an existing issuance before it claims a token with `SELECT ... FOR UPDATE SKIP LOCKED`; a unique violation or a token miss is re-read after rollback. A repeat or concurrent approve of the same request returns `409` "Already approved" (or "Already approved and sealed") with the existing `issuanceId` and `status`. A genuinely empty pool with no winner still returns `409` "No blank mC Token available". An archived campus, an archived or unlinked student, a hash mismatch, a course from another campus, or a missing Treasury address each return `409`. An oversize seal note returns `400` and reserves no token. Response `201`, with unsigned transactions when algod is reachable.

**Seal note.** Valid ARC-69 JSON, at most **1024** bytes. Top level: `standard` (`arc69`) and `description` (course code and name only). Exactly these nine `properties`: `schema` (`metabadge/1`), `institution_id`, `course_id`, `term`, `request_id`, `student_hash`, `session_asa`, `slo_sha256`, `slo`. `slo_sha256` is the SHA-256 of the canonical JSON of `slo`. The note never contains a Student ID, name or email. Shorten the SLO text if the note would exceed 1024 bytes (`400`).

**Record the seal.** After a human signs and sends the group, `POST /api/badge-requests/:id/sealed` with `{ txId }` marks the issuance `sealed`. That reserved token is then a metaBADGE. When the indexer is reachable, the txId must be a confirmed group of those three transactions, including the acfg role fields: manager, freeze and clawback must be the issuer, and reserve must be empty. A mismatch returns `409` and stores nothing. If the indexer has not caught up yet (txId not found), the response is `409` ("not indexed yet, retry shortly") and the seal is not recorded as unverified. If the indexer is down, the seal is recorded as not chain-verified; a later matching check upgrades it. A later check that does not match leaves an unverified seal unchanged, returns `409`, and is logged on the server.

**Release.** `POST /api/badge-requests/:id/release` (campus-scoped admin, write access) returns a reserved blank mC Token to the pool and keeps the issuance row as `released`. It deletes nothing, so the same request can be approved again. Releasing twice, or releasing a sealed issuance, returns `409`. It does not sign or send.

**Network.** Issuance is TestNet only for now. MainNet is blocked in code and is **not targeted for this release**; account recovery and reissue are **pending next release**. The configured network is read at runtime from `ALGORAND_NETWORK` first, then `NEXT_PUBLIC_NETWORK` / `NEXT_PUBLIC_ALGORAND_NETWORK` (names only; there is no MainNet config path). `.env.example` includes a commented `# ALGORAND_NETWORK=testnet` line. Builders also refuse algod suggested params whose genesis-id starts with `mainnet` or whose genesis hash is MainNet's, even when the app is configured for testnet.

**Treasury roles after the seal.** On TestNet the Treasury keeps manager, freeze and clawback after the seal. Keeping them means the Treasury can still change the asset after the seal. `/sealed` requires those three roles to stay with the issuer (a mismatch is `409`). Account recovery and reissue are pending next release. A sealed metaBADGE and its issuance row are never deleted; `DELETE` answers say "Deleting is not permitted."

**APIs** (signed-in, campus-scoped admin session):

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/badge-requests?campusId=` | On-chain requests, linked student, issuances |
| `POST` | `/api/badge-requests/approve` | Body includes `sessionAsa`; `201` and the unsigned seal group |
| `GET` | `/api/badge-requests/:id` | One issuance; a fresh unsigned seal group while `seal_queued` |
| `POST` | `/api/badge-requests/:id/sealed` | Body `{ txId }` |
| `POST` | `/api/badge-requests/:id/release` | Return a reserved token to the pool |

Status codes: `401` no valid admin session, `403` outside the admin's campus scope, `400` bad input or an oversize note, `404` unknown request hash (algod healthy) or unknown issuance id, `405` `DELETE` ("Deleting is not permitted."), `409` a rule refusal (including MainNet, and a duplicate approve with `issuanceId` and `status`), `503` algod down on approve or when params cannot be confirmed, and also when `DEMO_READ_ONLY=true` on approve, sealed and release.

Tests: `node --import tsx scripts/admin/check-badge-issuance.ts` (issuance, seal note, blank mC Tokens, genesis guard, release, `/sealed`), `node scripts/admin/check-postgres-stores.mjs` (PGlite + SQLite), and `node --import tsx scripts/admin/check-dashboard-wiring.ts` (dashboard client and error alerts). Concurrent approves: `node --import tsx scripts/admin/check-approve-concurrency.ts` (SQLite by default; `TEST_DB=pglite` for embedded Postgres; `PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres` for a local Postgres — the URL must point at localhost; the check creates and drops its own throwaway database and never reads `DATABASE_URL`). The on-chain reader helpers run with `node scripts/badges/check-chain-queue.mjs` (no network). `--simulate` also builds the real unsigned seal group offline; `--live --app <id>` reads TestNet only and writes nothing; `--live --app <id> --simulate --asa <blankMcTokenAsaId> --student <address>` runs an algod simulate dry run (nothing is signed or sent). The dashboard e2e is `PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/admin/e2e-badge-dashboard.mjs` after `npm run build` (Playwright is not a repo dependency).

## mC Wallet student sign-in

Students sign in to `/student` with the **mC Wallet** iOS app. The page shows a QR code; the student scans it in mC Wallet, and the phone confirms the sign-in directly with this web app. Because the phone contacts the app itself, the app has to be reachable from the phone over the network, not only on the computer running it. For local testing, keep the iPhone and the computer on the same Wi-Fi network; hosted deployments use their own public address.

---

metaCAMPUS - decentralized transcripting on the Algorand blockchain. Hashes show integrity; they are not a FERPA certification or legal opinion.
