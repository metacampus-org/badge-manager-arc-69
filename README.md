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

The catalog is a `CatalogStore` (`lib/storage/`). Locally it uses SQLite (`SQLITE_DB_PATH` or `data/metacampus.db`, foreign keys on). If `DATABASE_URL` is set, the catalog, student, badge request, badge-issuance, university sign-up and transcript stores use Postgres (Neon, via `@neondatabase/serverless`; Node 24, per `engines.node` `24.x`, lazy connect). The Postgres schema (`lib/storage/postgres-schema.ts`) is version 7, with idempotent `CREATE ... IF NOT EXISTS` DDL (plus one `DROP INDEX IF EXISTS` for the old per-ASA issuance unique) and a `schema_version` table, and is created on first use. Set `DATABASE_URL` only in the hosting environment, never in git. The same store checks run on an embedded Postgres with `node scripts/admin/check-postgres-stores.mjs` (PGlite, in memory, no network). Case-insensitive uniques differ slightly: Postgres `lower()` also folds non-ASCII letters (for example `É`/`é`), while SQLite `NOCASE` folds ASCII only; Student IDs are ASCII-only, so they are unaffected. The Neon pool gives up connecting after 5 s (`connectionTimeoutMillis`), so an unresponsive host returns the generic `500` quickly. **Known gap:** `/api/storage/save` and `/api/storage/load` still read and write a local `data/storage.json` file (save returns `503` when `DEMO_READ_ONLY=true`) and are not part of the Postgres stores; legacy `localStorage` data is not migrated either. Catalog, student and `/api/treasury/*` (seed) writes stay available even when `DEMO_READ_ONLY=true`. `POST` on the badge request routes (create, verify, approve, sealed and release) returns `503`.

**Tables:**

| Table | Columns | Unique (active rows only) |
| --- | --- | --- |
| `campuses` | `id`, `name`, `code`, `location`, `createdAt`, `updatedAt`, `archivedAt` | `code`, `name` (case-insensitive). Archived names and codes may be reused. |
| `departments` | `id`, `campusId` → `campuses.id`, `name`, `code`, timestamps, `archivedAt` | `code` and `name` within a campus, among active rows |
| `courses` | `id`, `departmentId` → `departments.id`, `name`, `code`, `credits` (0–60, optional), `description`, timestamps, `archivedAt` | `code` within a department, among active rows |

**Migration.** `lib/academic-structure.ts` records schema version 5 in SQLite `PRAGMA user_version` (version 5 adds `badge_requests` and drops the per-ASA issuance unique; existing rows are kept). It creates the academic tables with `CREATE TABLE IF NOT EXISTS`, adds `archivedAt` if it is missing, keeps unique name/code indexes only on active rows (`WHERE archivedAt IS NULL`), and creates the `students`, `treasury_seeds`, `badge_requests` and `badge_issuances` tables. New databases no longer get a `blank_mc_tokens` table; an older database keeps its table and rows untouched. It runs whenever the database is opened (`lib/sqlite-service.ts`, `lib/db-init.ts`) and does not touch `transcripts` or `university_signups`. Those SQLite tables are created by `ensureUniversitySqliteSchema` in `lib/university-records.ts`. On Postgres, `lib/storage/postgres-schema.ts` records `schema_version` 7 (versions 4 through 7 cover the catalog stores, then sign-ups and transcripts, then the pending-email unique index, then `badge_requests` with the per-ASA issuance unique dropped, since every metaBADGE is a unit of the same mC Token).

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

Sign-ups and transcripts go through `getUniversityStore()` (`lib/university-records.ts`). With `DATABASE_URL` set they use the same Neon Postgres adapter (lazy connect, 5 s timeout); otherwise they use SQLite. The five routes are `/api/university-signup`, `/api/university-signups`, `/api/approve-university`, `/api/reject-university` and `/api/update-transcript`; their responses are unchanged, except the generic database-error bodies: the sign-up POST (`/api/university-signup`) answers "Failed to create signup request"; the sign-up list (`/api/university-signups`) answers "Failed to fetch signup requests" when its query fails (on Postgres, which connects lazily, this also covers connection errors) and "Internal server error" when the SQLite database cannot be opened. When `DEMO_READ_ONLY=true`, a sign-up is email-only (no row is written).

A partial unique index on `lower(contactEmail) WHERE status='pending'` means a second pending sign-up for the same email returns `409` with `existingRequestId`, and that loser sends no email. After an approve or a reject, a new pending sign-up for the same email is allowed.

A Neon database at schema version 5 migrates to version 6 on first use. The same fail-loud check runs on SQLite when creating the unique index: the index is not created, nothing is deleted, only the row ids are named, and `user_version` is unchanged. If duplicate pending rows already exist, the check fails loudly, deletes nothing, and names only the row ids (no emails). While those rows exist, the whole database-backed app returns a generic `500` (catalog included). After the rows are fixed by hand, the next request succeeds; no restart is needed.

If an older local SQLite database already has real sign-ups or transcripts, copy them into Postgres with `scripts/admin/import-university-records.ts` **before** the app writes to Postgres. This only matters for an old SQLite file with real data; a fresh Postgres database does not need it. The script reads `DATABASE_URL` and `SQLITE_DB_PATH` from the environment and never prints them. `--dry-run` is fully read-only: it creates no schema, reports would-create tables, and lists duplicate pending sets by row id. A real import refuses to run while those duplicates exist. Same-id rows with identical contents are skipped; rows with different contents are reported as conflicts by field name and are not overwritten. The exit code is non-zero on problems.

Tests: `node --import tsx scripts/admin/check-university-records.ts` and `node --import tsx scripts/admin/check-signup-concurrency.ts` (SQLite by default; `TEST_DB=pglite` for embedded Postgres; `PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres` for a local Postgres — the URL must point at localhost; the check creates and drops its own throwaway database and never reads `DATABASE_URL`). `check-postgres-stores.mjs` also runs the university-records checks. The concurrency script can hit a running `next start` with `BASE_URL`; set `TRUST_PROXY_HEADERS=true` or `VERCEL=1` so the `/api` rate limit does not share one bucket.

Pointing a hosted deploy at Postgres (setting `DATABASE_URL` in the hosting environment, for example Vercel with Neon) is a deploy-time step. This repo does not ship a connection string. For the Neon setup steps on Vercel, see [`docs/VERCEL_DEPLOYMENT.md`](docs/VERCEL_DEPLOYMENT.md).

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

The super admin sets each campus Treasury address in **Campuses** (`/university-admin/academics`, **Set Treasury** / **Change Treasury** on the campus row). It is stored on the campus in the database (`campuses.treasuryAddress`), validated as an Algorand address, TestNet only (MainNet is refused with `409`), and every set or change writes a `campus_treasury_history` row with the old and new address and the super admin's email. University admins see the address and its history read-only. The API is `GET` / `PUT /api/admin/campuses/:id/treasury` (`{ treasuryAddress }`); `PUT` is `403` for university admins and `401` without a session, and `DELETE` is `405`. The app stores the address only; it never signs, holds keys or submits.

**Treasury sign-in for Approve and Record seal.** Approve and Record seal need the campus Treasury to sign in with Badge Manager iOS (protocol: treasury-auth-protocol-v1), for every admin role, on top of the Google admin session and campus scope. On the dashboard, **Sign in as campus Treasury** (or the optional step right after Google sign-in, `/auth/treasury`, which can be skipped) calls `POST /api/auth/treasury/challenge` with `{ campusId }` and shows a QR with the deep link `mcbadgemanager://treasury-auth?v=2&purpose=step-up&sid=…&nonce=…&campus=…&treasury=…&network=testnet&callback=<origin>/api/auth/treasury/callback`. The origin is `MC_MANAGER_CALLBACK_BASE_URL`, then `MC_WALLET_CALLBACK_BASE_URL`, then `NEXT_PUBLIC_PORTAL_URL`, then the LAN address only when `NODE_ENV=development`; it must be an origin (a trailing slash is stripped) and https outside development. Without one, the challenge answers `500` with "MC_MANAGER_CALLBACK_BASE_URL is not set…" and the dialog shows that message with **Retry** (the mC Wallet student sign-in keeps `MC_WALLET_CALLBACK_BASE_URL` as before). Badge Manager iOS signs the sign-in message (ed25519 over "MX" + message, as `algosdk.signBytes`) with the Treasury key on the phone and posts `{ v: 2, sid, nonce, address, signature }` (no purpose; the server uses the purpose stored on the session row) to the callback; the server checks it with `algosdk.verifyBytes` against the campus Treasury (expired `410`, reused `409`, nonce or signature `401`, another signer `403` "Signer is not this campus's Treasury"). The dialog polls `GET /api/auth/treasury/status?sid=`; once verified, the server sets the httpOnly `mc_treasury_auth` cookie (15 minutes), valid only for the same Google session, the same campus and while that campus keeps the same Treasury address. One campus at a time. Sign-in sessions are stored in the database (table `treasury_auth_sessions`: sid, nonce, campus, Treasury, origin, a hash of the admin session, status `pending` → `verified` → `collected`, expiry; SQLite `user_version` 8, Postgres `schema_version` 10), so a challenge, the iOS callback and the status poll may land on different serverless instances. Each transition is one conditional `UPDATE … WHERE status = …` checked by its row count: of several identical callbacks exactly one wins, a second one after verify answers `409`, one after the browser collected the sign-in `410`, and only one status poll receives the cookie. Expired rows are pruned on use. The callback body is read as text and capped at 4 KB (`413` above that, before parsing); `v` must be the number `2` and the signature standard padded base64 (88 characters ending in `==`, 64 bytes). Signing out clears `mc_treasury_auth` along with the admin session. Rate limits are per client IP, each route group on its own counter: status poll `treasury-poll` 60 a minute (the dialog polls every 2.5 s), `treasury-challenge` 10, `treasury-callback` 20 plus 10 failed attempts per sid (then `429`), `admin-session` 60; other `/api/auth` routes keep 20 and general routes 60. The counters are in memory, so on Vercel they are per instance (no shared store, no new service). Tests: `scripts/admin/check-treasury-auth.ts` (SQLite and `TEST_DB=pglite`) and `scripts/admin/check-rate-limits.ts`. Without it, approve and sealed answer `403` "Sign in with Badge Manager iOS as the campus Treasury". Google sign-in alone still covers campuses, courses, and viewing, recording and verifying requests. The web never holds keys, signs or submits.

**Treasury-only login with mC Badge Manager App.** The sign-in page offers **Sign in with mC Badge Manager App (campus Treasury)** next to the existing sign-in. It uses the same protocol v2 endpoints with `POST /api/auth/treasury/challenge { purpose: "login", campusId }` and no other session: the campus is picked first (public list: `GET /api/auth/treasury/campuses`, active campuses with a Treasury, names only), the QR and a paste link are shown, and the status poll is bound to the browser by the httpOnly `mc_treasury_login_pending` cookie. The picked campus is only the entry point for the deep link. The login is granted when the signer is the Treasury (campus row, then `CAMPUS_TREASURY_ADDRESSES`) of at least one active campus, and it covers **every** such campus. A signer that is the Treasury of no campus gets "This wallet isn't the Treasury for any campus." and no session. On success the server sets `mc_treasury_login` (httpOnly, SameSite=Lax, Secure in production, one hour) for the signer's Treasury address, and clears any admin session cookie on that browser. Each request recomputes the set of active campuses whose resolved Treasury is that address, so changing a campus's Treasury or archiving it drops that campus from the login; when none is left the login ends (`401`, sign in again). A Treasury login can edit each campus in its scope (not archive it), manage those campuses' departments and courses (add, edit, archive; nothing is deleted), and view, verify, approve and record seals for their badge requests (the login is the Treasury proof, so no extra sign-in is needed). Campuses outside the scope stay denied (`403` or `404`). It cannot create campuses, set or change a Treasury address, approve university sign-ups, use the student, seed, chain, curriculum or super-admin routes (`403`), or open the Students, Campus Treasury and Super Admin pages. **One Treasury for all campuses.** For now one Treasury account, the holder of the freeze and clawback roles of mC Token (ASA 773957514) (today `I4ZBH6RZRTFQN6DSTYJESIGK4VPSMDTXSXJEYEVBADVDQFSOQR4OV55BVE` on TestNet), signs and writes for all of its campuses; per-campus Treasury roles are deferred, and nothing reconfigures the asset (no `acfg`). Campuses that issue metaBADGES point their Treasury at the account that holds those roles. One sign-in covers every campus with that Treasury. A Treasury account created on the device can sign in and manage its campuses, but it can't seal metaBADGES until it holds the roles: Approve answers `409` "This Treasury isn't the mC Token (ASA 773957514) freeze and clawback account, so it can sign in and manage campuses but can't seal metaBADGES. Set this campus's Treasury to the account that holds those roles." The Google-plus-Treasury step-up for Approve and Record seal stays per campus. Signing out clears the login. **Protocol v2.** The deep link is `mcbadgemanager://treasury-auth?v=2&purpose=<login|step-up>&sid=…&nonce=…&campus=…&treasury=…&network=testnet&callback=…`, and the signed message starts with "metaCAMPUS Treasury sign-in v2" followed by "purpose: login" or "purpose: step-up". The callback body `{ v: 2, sid, nonce, address, signature }` carries no purpose: the server takes it from the session row and verifies only over the message with that purpose, so a login signature cannot satisfy a step-up and the reverse. A v1 callback gets `400` "Update mC Manager to the latest version." **Server-side login sessions.** Each issued login is recorded in `treasury_login_sessions` and checked on every request; logout ends it, so a copied cookie fails after logout. Each campus has a counter that goes up when its Treasury changes or it is archived or unarchived, and a login stores each campus's counter when it is issued; a campus is in the login's scope only while its counter is unchanged, so a campus whose Treasury went A → B → A does not rejoin an old login while the login's other campuses stay. For the login scope a campus counts only when its Treasury comes from the campus row or `CAMPUS_TREASURY_ADDRESSES`, not from the global `NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS` fallback (Approve keeps the existing resolution). Only a super admin can change a campus code (`403` "Only a super admin can change a campus code."); in the read-only demo, campus edits by non-super sessions answer `503`. The unauthenticated login challenge answers `404` "Choose a campus from the list." for an unknown, archived or no-Treasury campus. Pages show "Only scan a QR code you opened yourself." Sign-in sessions are stored with `purpose` `step-up` or `login` (SQLite `user_version` 9, Postgres `schema_version` 10 → 11). Tests: `scripts/admin/check-campus-authz.ts`.

Only canonical Algorand addresses are stored as a campus Treasury: the address must round-trip through `algosdk.decodeAddress` / `encodeAddress` (stricter than `algosdk.isValidAddress`; Badge Manager iOS applies the canonical rule), and the all-zero address is refused (`400`). In the read-only demo the address can be viewed but not set (`503`).

The Treasury address resolves in this order: the address stored on the campus, then `CAMPUS_TREASURY_ADDRESSES` (per-campus map), then `NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS`. The two env variables are fallbacks. When none is set, approve, seed and the Treasury page show "Treasury not configured — super admin can set it in Campuses" (`409` on approve and seed). The TestNet mC Token ASA id `773957514` may be set with `NEXT_PUBLIC_MC_TOKEN_ASA_ID`; if it is unset, the page shows "not configured". Chain lookup failures return a generic message to the client; raw algod errors are not forwarded.

The Treasury also sends the mC Token unit for each metaBADGE (see below). That is the same mC Token ASA `773957514` shown on this page; nothing new is minted.

### Badge requests and issuance (University Admin)

Issuance is **TestNet only**. The app never signs or sends and holds no keys. Terminology: a course is taught as one or more **sessions** per term (never "class"); `sessionAsa` / `session_asa` is the ASA id of that session's SLO text. A **metaBADGE** is **1 unit of mC Token** (ASA `773957514`) sent from the campus Treasury to the student's wallet; say metaBADGE only once its seal is recorded.

The `/university-admin` dashboard uses the APIs below (`lib/issuance-client.ts`): pick a campus, record a badge request for a linked student, record that the campus verified the student's identity and wallet, approve the request (course, term, session ASA id, SLOs), show the unsigned seal group for a human to sign in the Treasury wallet, record the signed group's transaction id, or release an unsigned seal group. Errors show as alerts with their status: `409` for MainNet, a rule refusal ("Not allowed right now"), or a duplicate approve (the response includes `issuanceId` and `status`), and `503` when algod is down or the app is in the read-only demo.

**Requests (off-chain).** Badge requests are rows in the app database (`badge_requests`), not on-chain app calls; the metaCAMPUS badge app is no longer part of issuance. `POST /api/badge-requests` with `{ campusId, studentRowId, walletAddress, requestHash?, courseObject?, walletVerified? }` records a request (`201`). `walletAddress` must be the wallet linked to that active student on this campus. With `courseObject`, the request hash is derived from the course object and the student hash (`hashVerified`); otherwise the given `requestHash` (48 lowercase hex characters) or a random one is used. A repeat hash on the campus is `409`.

**Student portal.** The `/student` page files badge requests off chain through `POST /api/student/badge-requests` (body `{ walletAddress, campusId? }`) into the same `badge_requests` rows the admin queue reads; it no longer creates requests through the legacy badge app. Both `GET` and `POST` need proof that the caller controls the wallet: an `Authorization: Bearer` token from the mC Wallet sign-in. The student page sends that token only. If the connected wallet is not mC Wallet, or has no sign-in token, the page shows "Sign in with mC Wallet to file or view your metaBADGE requests." and sends no request. Production deployments must set `AUTH_SESSION_SECRET` (or `STORAGE_INTERNAL_KEY`): in production with neither set, the student route answers `503` with a server-config message instead of checking tokens with a dev secret. Missing or invalid proof is `401`; proof for a different wallet is `403`. The proof is checked before any lookup, so a caller without proof learns nothing about whether a wallet is linked. The app never signs and holds no keys. The server accepts the wallet only when it is linked to an active student (otherwise `404`), and a student-filed request is always unverified (`requestedBy` null): it cannot be approved until the campus verifies the student and wallet. If the wallet is linked on more than one campus, the student picks the campus (`409` without `campusId`). A second request while an earlier one is still open (not sealed; a released request counts as open, because the campus can approve it again) is `409`. A partial unique index on `badge_requests (campusId, walletAddress)` for open student-filed rows (SQLite schema v6, Postgres v8) enforces this at the database, so parallel POSTs for one wallet create exactly one request; requests filed by the campus are not limited by it. If an older database already has open student-filed duplicates, the migration stops with an error that names only the row ids. POST also runs approve's genesis check against algod (MainNet genesis id or hash is `409`; algod unreachable is `503`, nothing stored). The route has its own per-wallet limit (10 a minute) and per-IP limit (30 a minute), `429` over the limit, after the proof check. MainNet is `409`. `GET /api/student/badge-requests?walletAddress=` returns the wallet's requests with a stage (`pending_verification`, `awaiting_approval`, `seal_queued`, `sealed`, `released`), its linked campuses (campus id and name only, never the student row id or the campus Student ID), and `optedIn` for mC Token (read-only algod; `null` when algod cannot be read). The page shows "Request filed. Pending campus verification…" and, when the wallet has not opted in, a hint to opt in to ASA `773957514`. The read-only legacy badge display stays, so badges issued earlier stay verifiable. In the read-only demo, `POST /api/student/badge-requests` returns `503` like the other badge request writes; `GET` stays open.

**Identity and wallet verification.** Before approving, the campus verifies the student's identity and that the wallet is theirs, and records it: `walletVerified: true` on create, or `POST /api/badge-requests/verify` with `{ campusId, requestHash }`. Both store `walletVerifiedAt` and `verifiedBy` (the admin's email). Verify is idempotent and checks that the wallet is still the student's linked wallet. Approve refuses an unverified request with `409`.

**List.** `GET /api/badge-requests?campusId=` returns `{ campusId, mcTokenAsaId, requests, issuances }`: each request with its wallet, verification, linked student (`archived`, `walletMatches`) and any active (non-released) issuance. Loading the list reads no chain and writes nothing.

**Approve.** `POST /api/badge-requests/approve` body: `{ campusId, requestHash, courseId, term, sessionAsa, slo?, courseObject? }`. Checks, in order, before anything is stored:

1. The configured network, then algod params and the MainNet genesis check. MainNet (configured name, algod genesis-id starting with `mainnet`, or the official MainNet genesis hash) returns `409` "MainNet is not supported in this release…". If params cannot be read, `503`.
2. The request exists on this campus (`404` otherwise), has no active issuance (`409` "Already approved"), is verified (`409`), and its student is active and still linked to that wallet (`409`). An archived campus, a course from another campus, a hash mismatch or a missing Treasury address is `409`; an oversize seal note is `400`.
3. mC Token on algod (read-only): freeze and clawback must be the Treasury (`409` with the reason, see "One Treasury for all campuses") and the asset must have 0 decimals (`409` otherwise, nothing saved); the student wallet must have opted in, otherwise `409` "The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again."; the Treasury must hold at least 1 unit (`409`). If algod cannot be reached, `503` and nothing is stored.

On success it queues **one unsigned atomic group**, both sent by the Treasury, with one group id, returned as base64 msgpack (`unsignedTxns`):

1. `axfer` — 1 unit of mC Token to the student, with the seal note.
2. `afrz` — freeze the student's mC Token holding (`frozen=true`).

There is no `acfg` and no new asset. For a student's **second or later** metaBADGE the student's holding is already frozen, so `[0]` is a transfer sent by the Treasury as the mC Token clawback account (`assetSender` = Treasury, receiver = student); `[1]` is the same `afrz`. The app picks this path automatically when the student's (or the Treasury's) holding is frozen, or when the same wallet already has another active issuance. Why this option, how it was checked against Algorand and algosdk 3.5.2, and the signing-order note for two pending metaBADGES: [docs/second-badge-transfer.md](docs/second-badge-transfer.md).

**Concurrency.** SQLite holds a write lock for the approve transaction. On Postgres, approve takes `pg_advisory_xact_lock` on the campus and request hash, then on the student wallet, re-checks for an existing issuance, picks the transfer path, inserts the issuance and claims the request row (`UPDATE badge_requests SET issuanceId = ? WHERE … AND issuanceId IS NULL`). A unique violation or a lost claim is re-read after rollback. A repeat or concurrent approve of the same request returns `409` "Already approved" (or "Already approved and sealed") with the existing `issuanceId` and `status`. Response `201`, with unsigned transactions when algod is reachable.

**Seal note.** Valid ARC-69 JSON, at most **1024** bytes, carried on the `axfer`. Top level: `standard` (`arc69`) and `description` (course code and name only). Exactly these nine `properties`: `schema` (`metabadge/1`), `institution_id`, `course_id`, `term`, `request_id`, `student_hash`, `session_asa`, `slo_sha256`, `slo`. `slo_sha256` is the SHA-256 of the canonical JSON of `slo`. The note never contains a Student ID, name or email. Shorten the SLO text if the note would exceed 1024 bytes (`400`).

**Record the seal.** After a human signs and sends the group, `POST /api/badge-requests/:id/sealed` with `{ txId }` marks the issuance `sealed`; the sent unit is then a metaBADGE. When the indexer is reachable, the txId must be a confirmed group of exactly those two transactions: `[0]` an `axfer` of 1 mC Token from the Treasury to the student with the stored note (on the clawback path, taken from the Treasury's own holding; on the plain path, not a clawback transfer), and `[1]` an `afrz` of the student's holding with `frozen=true`. A mismatch returns `409` and stores nothing. If the indexer has not caught up yet (txId not found), the response is `409` ("not indexed yet, retry shortly"). If the indexer is down, the seal is recorded as not chain-verified; a later matching check upgrades it. A later check that does not match leaves an unverified seal unchanged, returns `409`, and is logged on the server.

**Release.** `POST /api/badge-requests/:id/release` (campus-scoped admin, write access) sets an unsigned seal group aside: the issuance row stays as `released` and the request can be approved again. It deletes nothing and moves no asset. Releasing twice is `409`. A sealed metaBADGE cannot be released (`409`). Issuances queued in the earlier seal group format (before this release) cannot be signed now; release them and approve the request again.

**Network.** Issuance is TestNet only. MainNet is not supported in this release; account recovery and reissue are **pending next release**. The configured network is read at runtime from `ALGORAND_NETWORK` first, then `NEXT_PUBLIC_NETWORK` / `NEXT_PUBLIC_ALGORAND_NETWORK` (names only; there is no MainNet config path). `.env.example` includes a commented `# ALGORAND_NETWORK=testnet` line. Builders also refuse algod suggested params whose genesis-id starts with `mainnet` or whose genesis hash is MainNet's, even when the app is configured for testnet.

**Treasury roles.** On TestNet the Treasury keeps manager, freeze and clawback of mC Token. Clawback is used only as the Treasury's transfer mechanism for a student's later metaBADGES; the app has no other use for it. metaBADGES are not taken back. Account recovery is pending next release. Badge requests, issuance rows and sealed metaBADGES are kept; `DELETE` answers say "Deleting is not permitted."

**APIs** (signed-in, campus-scoped admin session):

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/badge-requests?campusId=` | Off-chain requests, verification, linked student, issuances |
| `POST` | `/api/badge-requests` | Record a request for a linked student (`201`) |
| `GET` | `/api/student/badge-requests?walletAddress=` | Student portal: the wallet's requests, stages, linked campuses, mC Token opt-in (needs wallet proof) |
| `POST` | `/api/student/badge-requests` | Student portal: file one unverified request (`201`; needs wallet proof) |
| `POST` | `/api/badge-requests/verify` | Record identity and wallet verification |
| `POST` | `/api/badge-requests/approve` | Body includes `sessionAsa`; `201` and the unsigned seal group |
| `GET` | `/api/badge-requests/:id` | One issuance; a fresh unsigned seal group while `seal_queued` |
| `POST` | `/api/badge-requests/:id/sealed` | Body `{ txId }` |
| `POST` | `/api/badge-requests/:id/release` | Set an unsigned seal group aside |

Status codes: `401` no valid admin session, `403` outside the admin's campus scope or (approve and sealed) no Treasury sign-in for the campus, `400` bad input or an oversize note, `404` unknown request hash or issuance id, `405` `DELETE` ("Deleting is not permitted."), `409` a rule refusal (MainNet (create, verify, approve), unverified request, mC Token decimals other than 0, wallet not opted in, Treasury holds no mC Token, and a duplicate approve with `issuanceId` and `status`), `503` algod down on approve or when params cannot be confirmed, and also when `DEMO_READ_ONLY=true` on create, verify, approve, sealed and release.

Tests: `node --import tsx scripts/admin/check-badge-issuance.ts` (requests, verification, approve checks, both transfer paths, seal note, genesis guard, release, `/sealed`, SQLite migration), `node scripts/admin/check-postgres-stores.mjs` (PGlite, including the Postgres v6 → v7 migration), and `node --import tsx scripts/admin/check-dashboard-wiring.ts` (dashboard client and error alerts). Concurrent approves: `node --import tsx scripts/admin/check-approve-concurrency.ts` (SQLite by default; `TEST_DB=pglite` for embedded Postgres; `PG_TEST_URL=postgres://user@127.0.0.1:5432/postgres` for a local Postgres — the URL must point at localhost; the check creates and drops its own throwaway database and never reads `DATABASE_URL`). Tests never call TestNet (algod and indexer are faked; `MC_LIVE_TESTNET` stays unset). The legacy chain-queue helpers run with `node scripts/badges/check-chain-queue.mjs` (no network); `--simulate` also builds the real unsigned seal group offline for both transfer paths; `--live --app <id> --simulate --student <address>` runs an algod simulate dry run on TestNet (nothing is signed or sent). The dashboard e2e is `PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/admin/e2e-badge-dashboard.mjs` after `npm run build` (Playwright is not a repo dependency).

## mC Wallet student sign-in

Students sign in to `/student` with the **mC Wallet** iOS app. The page shows a QR code; the student scans it in mC Wallet, and the phone confirms the sign-in directly with this web app. Because the phone contacts the app itself, the app has to be reachable from the phone over the network, not only on the computer running it. For local testing, keep the iPhone and the computer on the same Wi-Fi network; hosted deployments use their own public address.

---

metaCAMPUS - decentralized transcripting on the Algorand blockchain. Hashes show integrity; they are not a FERPA certification or legal opinion.
