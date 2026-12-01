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

The catalog is a `CatalogStore` (`lib/storage/`). Locally it uses SQLite (`SQLITE_DB_PATH` or `data/metacampus.db`, foreign keys on). If `DATABASE_URL` is set, the catalog, student, badge-issuance and blank mC Token stores use Postgres (Neon, via `@neondatabase/serverless`; Node 22+). The Postgres schema (`lib/storage/postgres-schema.ts`) mirrors schema version 4 with idempotent `CREATE ... IF NOT EXISTS` DDL and a `schema_version` table, and is created on first use. Set `DATABASE_URL` only in the hosting environment, never in git. The same store checks run on an embedded Postgres with `node scripts/admin/check-postgres-stores.mjs` (PGlite, in memory, no network). Case-insensitive uniques differ slightly: Postgres `lower()` also folds non-ASCII letters (for example `É`/`é`), while SQLite `NOCASE` folds ASCII only; Student IDs are ASCII-only, so they are unaffected. The Neon pool gives up connecting after 5 s (`connectionTimeoutMillis`), so an unresponsive host returns the generic `500` quickly. **Known gap:** with `DATABASE_URL` set, university sign-ups and transcripts still use SQLite; they must move to Postgres before the Vercel release (next batch). Catalog, student and treasury-queue writes stay available even when `DEMO_READ_ONLY=true` (on-chain and badge-mint paths stay read-only).

**Tables:**

| Table | Columns | Unique (active rows only) |
| --- | --- | --- |
| `campuses` | `id`, `name`, `code`, `location`, `createdAt`, `updatedAt`, `archivedAt` | `code`, `name` (case-insensitive). Archived names and codes may be reused. |
| `departments` | `id`, `campusId` → `campuses.id`, `name`, `code`, timestamps, `archivedAt` | `code` and `name` within a campus, among active rows |
| `courses` | `id`, `departmentId` → `departments.id`, `name`, `code`, `credits` (0–60, optional), `description`, timestamps, `archivedAt` | `code` within a department, among active rows |

**Migration.** `lib/academic-structure.ts` records schema version 4 in `PRAGMA user_version` (Postgres: the `schema_version` table). It creates the tables with `CREATE TABLE IF NOT EXISTS`, adds `archivedAt` if it is missing, keeps unique name/code indexes only on active rows (`WHERE archivedAt IS NULL`), and creates the `students` and `treasury_seeds` tables. It runs whenever the database is opened (`lib/sqlite-service.ts`, `lib/db-init.ts`) and does not touch `transcripts` or `university_signups`.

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

---

### Badge Requests Queue (University Admin)

The queue on `/university-admin` merges two sources, deduped by request hash:

- **Local:** requests in `data/storage.json` / browser storage (made through this web app).
- **On chain:** requests mC Wallet sends straight to the official metaCAMPUS badge app. An admin-only, read-only route reads those requests from the app's on-chain state and looks up the sender, round and transaction on the TestNet indexer.

Each row is marked Local, On-chain or Local + on-chain. A request is approved if either side says so. Loading the page sends no transactions and writes nothing; if algod, the indexer or the app id is missing, the page shows local requests and a notice. Approving a chain-only request saves a local record (`chain-<hash>`) and passes the chain hash to `approve_badge_request`, which the contract only accepts from the badge app's creator address. Test: `node scripts/badges/check-chain-queue.mjs` (no network); `--live --app <id> [--expect <hash>,...] [--simulate]` reads TestNet and dry-runs the approve through algod simulate without signing or sending.

## mC Wallet student sign-in

Students sign in to `/student` with the **mC Wallet** iOS app. The page shows a QR code; the student scans it in mC Wallet, and the phone confirms the sign-in directly with this web app. Because the phone contacts the app itself, the app has to be reachable from the phone over the network, not only on the computer running it. For local testing, keep the iPhone and the computer on the same Wi-Fi network; hosted deployments use their own public address.

---

metaCAMPUS - decentralized transcripting on the Algorand blockchain. Hashes show integrity; they are not a FERPA certification or legal opinion.
