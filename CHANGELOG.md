# Changelog

All notable changes to the metaCAMPUS demo repository are listed here.

## Unreleased

### One Treasury sign-in covers every campus with that Treasury

- Protocol v2: the deep link carries `v=2&purpose=<login|step-up>` right after the scheme, and the signed message is "metaCAMPUS Treasury sign-in v2" with "purpose: login" or "purpose: step-up" as its second line. The callback body `{ v: 2, sid, nonce, address, signature }` has no purpose; the server uses the purpose stored on the session row. A v1 callback gets `400` "Update mC Manager to the latest version."
- Treasury-only logins are recorded server-side (`treasury_login_sessions`, `treasury_login_campus_left`, `treasury_login_campus_snapshot`, added in the same SQLite 9 and Postgres 11 migrations). Logout ends the login, and a campus whose Treasury changed or that was archived leaves the login and does not rejoin it if it comes back.
- Login scope uses the campus row, then `CAMPUS_TREASURY_ADDRESSES`, not the global `NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS` fallback.
- Only a super admin can change a campus code (`403` "Only a super admin can change a campus code."). In the read-only demo, campus edits by non-super sessions answer `503`.
- The unauthenticated login challenge answers one `404` "Choose a campus from the list." for an unknown, archived or no-Treasury campus.
- DELETE on students, Treasury seeds and badge-request approval answers "Deleting is not permitted." (students add "Archive the student instead.").
- "Only scan a QR code you opened yourself." is shown on the Treasury login page and in the step-up dialog.
- A Treasury-only login now covers every active campus whose resolved Treasury (campus row, then the env fallbacks) is the verified signer, not only the campus picked before the QR; the picked campus is the entry point for the deep link. The set is recomputed on each request, so a changed Treasury or an archived campus drops out, and the login ends when no campus is left. Fail closed when the signer is the Treasury of no campus: "This wallet isn't the Treasury for any campus." Out-of-scope campuses stay denied. Creating campuses, setting a Treasury and sign-up approval stay super-admin-only. The Google-plus-Treasury step-up for Approve and Record seal stays per campus.
- Approve `409` when the campus Treasury is not mC Token's freeze and clawback account now reads: "This Treasury isn't the mC Token (ASA 773957514) freeze and clawback account, so it can sign in and manage campuses but can't seal metaBADGES. Set this campus's Treasury to the account that holds those roles." (the asset id comes from the config). The other `409` answers are unchanged.

### Treasury-only login with mC Badge Manager App; campus data for university admins

- New entry point on the sign-in page: **Sign in with mC Badge Manager App (campus Treasury)** (`/auth/treasury-login`). It uses the protocol v1 challenge, callback and status endpoints with `{ purpose: "login", campusId }` and no other session. The login is granted only when the signer is the resolved Treasury of the picked campus; a signer that is the Treasury of no campus gets "This wallet isn't the Treasury for any campus." and no session.
- New cookies: `mc_treasury_login` (httpOnly, SameSite=Lax, Secure in production, one hour, one campus) and `mc_treasury_login_pending` (binds a pending login to its browser, path `/api/auth/treasury`). New endpoint: `GET /api/auth/treasury/campuses` (campus picker). `GET /api/auth/admin-session` also reports a Treasury login (`provider: "treasury"`, `role: "campus_treasury"`).
- A Treasury login can edit its campus, manage its departments and courses (add, edit, archive), and view, verify, approve and record seals for its badge requests. It cannot create, archive or unarchive campuses, set a Treasury address, approve university sign-ups or use student, seed, chain, curriculum or super-admin routes (`403`). A Google admin token on the request always takes precedence, so Google admins keep the same Approve gating (Google session plus the `mc_treasury_auth` step-up).
- Schema: `treasury_auth_sessions.purpose` (`step-up` or `login`) and `.failure`. SQLite `user_version` 8 → 9, Postgres `schema_version` 10 → 11; a failed migration throws and rolls back.
- University admins (`ADMIN_EMAIL_ALLOWLIST` plus `ADMIN_CAMPUS_SCOPES`): **Add campus** is now shown only to super admins (it always answered `403` for others). Editing scoped campuses and managing their courses and requests was already allowed and is now covered by an authorization matrix test.
- Treasury sign-in callback origin: `MC_MANAGER_CALLBACK_BASE_URL` first, then `MC_WALLET_CALLBACK_BASE_URL`, then `NEXT_PUBLIC_PORTAL_URL`, then LAN auto-detect only with `NODE_ENV=development`. The value must be an origin, https outside development; the error text names `MC_MANAGER_CALLBACK_BASE_URL`. The mC Wallet student sign-in is unchanged.
- The Treasury sign-in dialog shows the server's message (or a network or timeout message) with **Retry** when the challenge fails, instead of an empty QR area, and shows the deep link with **Copy link** for pasting on the phone.

### Campus Treasury sign-in with Badge Manager iOS for Approve and Record seal

- Approve (build and queue the unsigned seal group, plain or clawback path) and Record seal (attest the confirmed txId) now need a campus Treasury sign-in from Badge Manager iOS, for every admin role, on top of the Google admin session and campus scope. No admin session is `401`; an admin session without a valid `mc_treasury_auth` cookie for the request's campus is `403` "Sign in with Badge Manager iOS as the campus Treasury"; a campus with no Treasury is `409`. Protocol: treasury-auth-protocol-v1.
- New endpoints: `POST /api/auth/treasury/challenge` (`{ campusId }` → sid, nonce, deep link and QR; 5 minutes, single use), `POST /api/auth/treasury/callback` (from Badge Manager iOS: `{ v: 1, sid, nonce, address, signature }`, ed25519 over "MX" + the sign-in message, checked with `algosdk.verifyBytes` against the campus Treasury) and `GET /api/auth/treasury/status?sid=` (the browser polls; on verified it sets the httpOnly `mc_treasury_auth` cookie for 15 minutes). The cookie is valid only for the same Google session, the same campus and while the campus Treasury address is unchanged.
- `GET /api/badge-requests` adds `treasuryAuth` (`authorized`, `treasury`, `message`). `GET /api/badge-requests/:id` still shows an issuance with Google only, but returns the fresh unsigned seal group only with a Treasury sign-in (otherwise `unsignedTxns: null`, `treasuryAuthRequired: true` and the prompt).
- Dashboard: without a Treasury sign-in, **Approve…**, **Approve and queue seal group** and **Record seal** are disabled with the prompt, and **Sign in as campus Treasury** opens a dialog (campus picker when the admin sees more than one campus, QR and deep link, status polling) that enables them once verified. After Google sign-in, an optional, skippable step (`/auth/treasury`) offers the same sign-in.
- Google-only access is unchanged for campuses, courses (no deletes), and viewing, recording and verifying badge requests. The super-admin wallet sign-up approval on auth app `777397044` is unchanged. TestNet only; MainNet stays blocked. The web never holds keys, signs or submits.
- The Treasury sign-in status poll (`GET /api/auth/treasury/status`) has its own rate-limit bucket (see the follow-up below).

### Treasury sign-in sessions in the database, separate rate-limit buckets, stricter callback

- Sessions are in the database (`treasury_auth_sessions`), not process memory, so the flow works across serverless instances. SQLite `user_version` 7 → 8 and Postgres `schema_version` 9 → 10 add the table; a failed migration throws and rolls back. The wire protocol is unchanged (sid 32 and nonce 48 lowercase hex, same callback body, same paths).
- Status changes are single conditional updates checked by row count: exactly one of N identical callbacks wins; a repeat after verify is `409`, after collect `410`; only one status poll gets the cookie. Expired rows are pruned on use.
- Rate limits: `treasury-poll` 60 a minute, `treasury-challenge` 10, `treasury-callback` 20 plus 10 failures per sid, and `admin-session` 60 (before: 20, shared with everything under `/api/auth`), each per IP, so the 2.5 s poll no longer starves the others. Counters stay in memory: per instance on Vercel.
- Callback: `v` must be the number 1; the signature must be standard padded base64 (88 characters, 64 bytes); the body is capped at 4 KB (`413`) before parsing.
- Signing out also clears `mc_treasury_auth`.

### Campus Treasury address set by the super admin in Campuses

- Each campus can store its Treasury address in the database (`campuses.treasuryAddress`). SQLite moves to `user_version` 7 and Postgres to `schema_version` 9; both add the column (NULL for existing campuses) and a `campus_treasury_history` audit table. A migration error throws and leaves the version unchanged.
- The super admin sets or changes it from **Campuses** (`/university-admin/academics`) or `PUT /api/admin/campuses/:id/treasury` with `{ treasuryAddress }`: a valid Algorand address only, TestNet only (MainNet `409`), archived campus `409`. University admins see it read-only (`PUT` is `403`); no session is `401`; `DELETE` is `405`. Each set or change records the old and new address, the super admin's email, the time and the network.
- The Treasury address resolves from the campus first, then `CAMPUS_TREASURY_ADDRESSES`, then `NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS` (the env variables are now fallbacks). Campus API rows carry a `treasury` summary, and `GET /api/treasury` adds `treasurySource` and `treasuryMessage`.
- A missing Treasury now reads "Treasury not configured — super admin can set it in Campuses" on approve and seed (`409`), on the Campuses page and on the Campus Treasury page.
- The app stores the address only. It never signs, holds keys or submits transactions.
- Read-only demo: with `DEMO_READ_ONLY=true`, `PUT` and `PATCH /api/admin/campuses/:id/treasury` return `503` (middleware rule and a guard in the route); `GET` stays readable and the **Set Treasury** control is hidden.
- Concurrent saves: the current address is read inside the same transaction as the update (SQLite `BEGIN IMMEDIATE`, Postgres `SELECT … FOR UPDATE`), so each audit row records the address it actually replaced.
- The all-zero address (`AAAA…Y5HFKQ`) is refused with `400`.
- Only canonical addresses are accepted (`400` otherwise): the address must round-trip through `algosdk.decodeAddress` / `encodeAddress`. This is stricter than `algosdk.isValidAddress`, which accepts a final base32 character with non-zero padding bits that Badge Manager iOS rejects.

## 0.1.7 (2026-12-10)

### Configuration docs

- `.env.example` now documents `MC_WALLET_CALLBACK_BASE_URL`, the mC Wallet sign-in QR callback origin.

### Student wallet proof: mC Wallet sign-in only, production secret, client IP

- The student page uses only the mC Wallet sign-in Bearer token as proof. The Pera challenge-signing path (`signChallengeMessage`, `obtainWalletProofToken`) is removed. If the connected wallet is not mC Wallet, or has no token, the page shows "Sign in with mC Wallet to file or view your metaBADGE requests." and sends no request.
- The wallet-proof message constants moved out of the student route file into `lib/student-request-messages.ts`.
- In production with no `AUTH_SESSION_SECRET` (or `STORAGE_INTERNAL_KEY`), the student route answers `503` with a server-config message instead of using the dev secret.
- Rate limiting with `TRUST_PROXY_HEADERS=true` uses the rightmost `X-Forwarded-For` hop.
- `recordSealed` writes the seal and closes the request in one transaction.

### Student portal files off-chain badge requests

- `/student` files badge requests through `POST /api/student/badge-requests` into the app database (`badge_requests`), the same rows the University Admin queue reads. The on-chain request creation through the legacy badge app is removed from that page; the read-only legacy badge display stays.
- The student portal has no sign-in. A request is accepted only for a wallet linked to an active student and is always unverified, so the campus must verify the student and wallet before approve. Wallets linked on several campuses pick one. A second request while one is open is `409`; MainNet is `409`; the read-only demo blocks the `POST`.
- The student page shows request filed / pending campus verification, and a hint to opt in to mC Token (ASA `773957514`) when the wallet has not opted in.
- `docs/second-badge-transfer.md`: badges approved before requests moved off chain have no `badge_requests` row, so one released after this change cannot be approved again; handling those is pending next release.
- `RISK.md`: notes that on chain the Treasury keeps the mC Token clawback role for future recovery (pending next release), and that only the app and campus policy prevent moving units out of a student holding; the app has no code path that does it.


### metaBADGE = 1 unit of mC Token (off-chain requests, two-step seal group)

- Badge requests are recorded off-chain in the app database (`badge_requests`; `POST /api/badge-requests`, `POST /api/badge-requests/verify`). The campus verifies the student's identity and wallet before approving; `walletVerifiedAt` and `verifiedBy` are stored, and approve refuses an unverified request (`409`). The metaCAMPUS badge app is no longer part of issuance; the auth app is unchanged.
- A metaBADGE is now 1 unit of the existing TestNet mC Token (ASA `773957514`) sent from the campus Treasury. Nothing is minted. The blank mC Token pool, its mint-plan and record routes (`/api/treasury/blank-mc-tokens*`), its store and its dashboard text are removed.
- The unsigned seal group is `[0] axfer` 1 unit to the student with the seal note (same nine properties, 1024-byte limit) and `[1] afrz` of the student's holding; no `acfg`. Approve checks on algod that the student wallet has opted in to mC Token (`409` "The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again."), that the Treasury holds at least 1 unit, and that freeze and clawback are the Treasury; algod down is `503`. `/sealed` verifies the two-transaction group.
- Second and later metaBADGES: when the student's holding is frozen (or the wallet already has another active issuance), `[0]` is a transfer sent by the Treasury as the clawback account from its own holding. Chosen over unfreeze → transfer → refreeze; see `docs/second-badge-transfer.md`.
- Approve keeps its concurrency protections: Postgres advisory locks on the campus + request hash and on the student wallet, then a claim on the request row (`issuanceId`). Concurrency checks cover same-request and same-wallet races on SQLite and PGlite.
- Schema: SQLite `user_version` 4 → 5, Postgres `schema_version` 6 → 7. Both add `badge_requests` and an index on issuance wallet + ASA, and drop the per-ASA issuance unique (every metaBADGE is the same ASA). New databases get no `blank_mc_tokens` table; an existing one and its rows are left as they are. Issuances queued in the earlier seal group format cannot be signed now; release them and approve again.
- MainNet stays blocked: "MainNet is not supported in this release." Account recovery and reissue are pending next release.

### University sign-ups and transcripts on Postgres

- Sign-ups and transcripts now sit behind the async store (`getUniversityStore()`, `lib/university-records.ts`). With `DATABASE_URL` set they use Postgres (Neon); otherwise SQLite as before. Tables `university_signups` and `transcripts` are created under the same advisory lock; Postgres `schema_version` is now 6 (SQLite `user_version` stays 4). API responses are unchanged on both backends, except the generic database-error body on the sign-up route, which is "Failed to create signup request" on SQLite and Postgres; the Resend email behaviour is untouched. When `DEMO_READ_ONLY=true`, a sign-up stays email-only (no row is written). Setting `DATABASE_URL` in the hosting environment (for example Vercel with Neon) is a deploy-time step; this repo does not ship a connection string.
- A partial unique index on `lower(contactEmail) WHERE status = 'pending'` is the primary guarantee against a same-email sign-up race. 23505 (and the SQLite unique constraint) map to the existing `409` with `existingRequestId`; the insert commits before the Resend notification, so a loser sends no email. After an approve or a reject, a new pending sign-up for the same email is allowed. If a v5 database already has duplicate pending rows, the migration throws (count and row ids grouped by set, no emails) and changes nothing. The same fail-loud check runs on SQLite: creating the unique index fails, nothing is deleted, only the row ids are named, and `user_version` stays 4. While those duplicate pending rows exist, the whole database-backed app returns a generic `500` (catalog included); after the rows are fixed by hand, the next request succeeds and no restart is needed. Regression: `scripts/admin/check-signup-concurrency.ts` (50 rounds, 5 concurrent same-email sign-ups; SQLite, PGlite, or a local Postgres via `PG_TEST_URL`). For HTTP runs against `next start` (`BASE_URL`), set `TRUST_PROXY_HEADERS=true` or `VERCEL=1` so the `/api` rate limit does not share one bucket.
- `scripts/admin/import-university-records.ts` (`--dry-run`) copies existing SQLite sign-ups and transcripts into Postgres: idempotent, ids kept, one savepoint per row. Run it **before** the app writes to Postgres; it only matters when an older SQLite file already has real sign-ups. `--dry-run` writes nothing, including no schema (missing tables are would-create), reports pending-email duplicate sets (ids only) in the source and the target, and treats a same-id row with different contents as a conflict (field names only, not overwritten). A real import refuses to run while those duplicates exist; that preview is not labelled `DRY RUN:` and says "would insert" / "would skip" instead of "inserted" / "skipped". `--dry-run` and a successful real import keep the current "inserted" wording. The exit code is non-zero on problems. Legacy `data/storage.json` and `localStorage` data are not migrated. Checks: `scripts/admin/check-university-records.ts` (SQLite, PGlite, or a local Postgres via `PG_TEST_URL`), also run by `check-postgres-stores.mjs`.

### Badge Manager dashboard on the seal-group issuance APIs

- `/university-admin` now lists on-chain requests per campus from `GET /api/badge-requests?campusId=` and approves with `POST /api/badge-requests/approve`. It shows the unsigned seal group ([0] acfg seal with the ARC-69 note, [1] axfer to the student, [2] afrz), records the signed group's transaction id (`/sealed`), and can release a reserved blank mC Token (`/release`). It no longer calls the old local-storage approve flow. Nothing is signed or sent.
- `409` (MainNet, no blank mC Token, missing holding, duplicate approve) and `503` (algod down, or the read-only demo) show as clear alerts.
- A duplicate approve returns a plain `409`: "Already approved" while the seal is pending, or "Already approved and sealed" for a metaBADGE. The response includes `issuanceId` and `status`.
- Concurrent approves of the same request on Postgres are serialized per request (`pg_advisory_xact_lock` on campus + request hash) before a blank mC Token is claimed, so every loser gets the "Already approved" `409` with the winner's `issuanceId` and `status`, never "No blank mC Token available". A unique violation or token miss is re-read after rollback. Regression: `scripts/admin/check-approve-concurrency.ts` (100 rounds, 5 to 10 concurrent approves; SQLite, PGlite, or a local Postgres via `PG_TEST_URL`).
- DELETE answers say "Deleting is not permitted." The algod-down queue notice no longer says local requests are shown. MainNet's refusal says recovery and reissue are pending next release. `.env.example` has a commented `ALGORAND_NETWORK=testnet` line. The Node text now says Node 24.
- `check-chain-queue --simulate` checks the seal group (offline by default). With `--live --asa --student`, it runs an algod simulate dry run. Tests: `scripts/admin/check-dashboard-wiring.ts` and `scripts/admin/e2e-badge-dashboard.mjs` (headless Playwright via `PLAYWRIGHT_CORE`; Playwright is not a repo dependency; stubbed issuance API).

### Neon Postgres adapter

- With `DATABASE_URL` set, the catalog, student, badge-issuance and blank mC Token stores now use Postgres (Neon, `@neondatabase/serverless`) instead of returning 501. SQLite stays the default. The store interfaces are async; SQLite transactions stay atomic. Postgres schema: idempotent DDL plus a `schema_version` table (version 4). Blank mC Token reservation uses `SELECT ... FOR UPDATE SKIP LOCKED`; unique violations (23505) map to the same 409 messages. The same store checks also run on embedded Postgres (PGlite): `node scripts/admin/check-postgres-stores.mjs`.

### Writable academic catalog (sprint 0.1.7 item 1)

- Campuses, departments and courses now go through a `CatalogStore` (`lib/storage/`). The local adapter is SQLite (`better-sqlite3`, `SQLITE_DB_PATH`). If `DATABASE_URL` is set, a Neon Postgres adapter is selected but is not implemented yet and throws a clear error.
- Schema version 2 adds `archivedAt`. Lists hide archived rows unless `includeArchived=true`. Courses cannot be deleted (`DELETE` → 405); campuses and departments are archived too, because courses reference them. Archiving a campus or department cascades to its children; unarchive does not cascade.
- Catalog writes stay open when `DEMO_READ_ONLY=true`. On-chain and badge-mint paths stay read-only. Admin authentication is still required on write routes.
- University Admin (`/university-admin/academics`) can archive and restore rows, and can show archived ones.
- Tests: `scripts/admin/check-catalog-store.ts` and updates to `scripts/admin/e2e-academics.mjs`.

## 0.1.3 (2026-11-26)

This sprint put the metaCAMPUS Badge Manager on Algorand TestNet, with a TestNet badge app (777395328) and auth app (777397044).

### TestNet deploy flow and docs

- New `docs/TESTNET_REDEPLOY.md` walks through deploying the auth app and the badge app on TestNet. It explains which app ID goes in which env var (`NEXT_PUBLIC_APP_ID` for auth, `NEXT_PUBLIC_BADGE_APP_ID` for badge), registering an issuer (Opt In to the auth app, then the super admin's `assignUniversityRole` call), pointing the app at TestNet, and checking the result in [Lora](https://lora.algokit.io/testnet).
- Each step names the app it targets (auth or badge). If you see "invalid ApplicationArgs index 0", you used the badge app ID where the auth app ID belongs.
- `docs/AUTH_CONTRACT_BASE64.txt` and `docs/BADGE_CONTRACT_BASE64.txt` now start with the compiled bytecode that Lora's program fields expect. The base64 TEAL source is still there, clearly labelled as source. Pasting it as a program gives Lora's "program version 35" error.
- The Lora instructions create an app with the App ID left empty and On Complete set to NoOp. Lora has no "Create" option.
- App IDs are read only from env by their full names, and an unset, empty or `0` value fails loudly. A build check confirms the IDs reach the browser bundle.

### Badge Manager

- On-chain badge requests from the badge app now show in the Badge Requests Queue, merged with the app's own records. A request in both places shows as one "Local + on-chain" row. If algod can't be reached, the queue shows local requests and a notice.
- A row approved in the app but not on chain is labelled "Not yet approved on chain".
- The Approve toast now says "Approved in the app" and that no transaction was signed or sent.
- `/api/storage/save` creates the `data/` folder itself, so it no longer returns 500 on a fresh clone.
- University admins can add, list and edit campuses, departments and courses. There is no delete; DELETE returns 405.

### mC Wallet QR sign-in diagnostics

- If the phone's callback hasn't arrived after about 20 seconds, the sign-in dialog shows a "Still waiting for the phone" notice with the exact callback URL the phone has to reach.
- In development only, the server logs the callback URL it put in the QR, where that URL came from, and every callback attempt with its status. It never logs tokens, keys, signatures or nonces, and it logs nothing in production.

### Tests

- `scripts/check-app-ids.mjs` checks how app IDs are read from env and, with `--bundle`, that a finished build inlined them.
- `check-chain-queue` covers the queue merge and the on-chain label.
- An old-schema database fixture tests the academics migration.

### Cleanup

- Removed the unused `database/` folder (`crud.ts`, `db.ts`, `types.ts` and `metacampus_db.sh`). Nothing imported it, and its sample tables had `private_key` columns.
- Removed a tracked secret-scanner cache (`.cache_ggshield`) and added it to `.gitignore`.
- Removed five unused placeholder images from `public/`.
- Example LAN addresses in the docs now use the documentation address `192.0.2.10`.
- The version is now 0.1.3, moving straight from 0.1.1.

### Known limitations

- **Badge app storage is nearly full.** The badge app keeps everything in global state, with 10 text and 10 number slots fixed when it was created. Each request uses one of each. With 4 requests it uses 5 of 10 text slots and 6 of 10 number slots, so about 4 more requests fill it, and fewer if approvals land on chain. See "Badge app storage limit" in `docs/TESTNET_REDEPLOY.md`.
- **Approve only updates the app's own records.** Nothing is signed or sent on chain. The `create_meta_badge` state key is about 310 bytes, over the 64-byte key limit, so on-chain Approve can't work in this version.
- **The badge contract doesn't check the call type.** Its program never reads `OnCompletion`, so any account could update or delete the app. This comes from reading the TEAL, not an on-chain test. It's acceptable for a TestNet demo.
- **Status polls count toward the sign-in rate limit.** The browser's mC Wallet status polls share a per-IP counter with the 20-a-minute `/api/auth` limit. After a long wait, pressing "New QR" can return 429 for up to a minute.

### Next sprint

The badge contract is planned to move to box storage, with one box per request keyed by its hash. The issued badge becomes a per-student ARC-3 or ARC-19 asset, and bulky evidence stays off chain, stored only as a hash. That fixes the storage, key length and call-type limits, and it needs a new deploy with new app IDs.
