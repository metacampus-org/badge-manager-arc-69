# TestNet Smoke-Test Guide (0.1.7)

End-to-end TestNet smoke test for George and Charles covering the two Xcode iOS builds against `badge-manager-arc-69`.

## Pinned commits

| Repo | Branch | Commit |
| --- | --- | --- |
| `metacampus-org/badge-manager-arc-69` | `master` | `0.1.7` (`bda706a6` or later) |
| `metacampus-org/mC-Badge-Manager-iOS-Application` | `main` | `c89d36854eb3f2999942261c5bd125a3e4da08d8` |
| `metacampus-org/mC-Wallet-iOS-Application` | `main` | `657258e4` |

## Constants and rules

- **Network:** Algorand TestNet only (`https://testnet-api.algonode.cloud` and `https://testnet-idx.algonode.cloud`). MainNet is refused (`409`) across all three repos.
- **mC Token ASA:** `773957514` (0 decimals). Each **metaBADGE** is 1 unit of mC Token sent from the campus Treasury and sealed on chain. Nothing new is minted.
- **Campus Treasury (TestNet):** `I4ZBH6RZRTFQN6DSTYJESIGK4VPSMDTXSXJEYEVBADVDQFSOQR4OV55BVE` (holds manager, freeze and clawback roles on TestNet; clawback is used only as the Treasury's transfer mechanism for a student's second or later metaBADGE).
- **Signing boundary:** `badge-manager-arc-69` never signs or submits transactions and holds no Treasury keys. `mC Badge Manager` iOS (**mC Manager**) can hold the campus Treasury key in the device Keychain and signs only two things with it: the Treasury sign-in challenge, and one mC Token (`ASA 773957514`) opt-in (a 0-amount axfer to itself, TestNet only, after the "This signs one opt-in transaction." confirm). It never signs the seal group. A human signs and submits each unsigned seal group with the Treasury wallet outside the app. `mC Wallet` signs only the student's own opt-in and sign-in challenge with its Keychain key.
- **Immutability:** A sealed metaBADGE cannot be released. Deleting is not permitted (`405`).

---

## 1. Prepare `badge-manager-arc-69` (0.1.7, `bda706a6` or later)

For a hosted deployment on Vercel with Neon Postgres (`DATABASE_URL`), first follow [`docs/VERCEL_DEPLOYMENT.md`](VERCEL_DEPLOYMENT.md).

Run `badge-manager-arc-69` either on a hosted TestNet deployment or locally on your Mac (`npm ci && npm run dev`, reachable from the iPhone or Simulator on your LAN, e.g. `http://192.0.2.10:3000`).

Confirm these environment settings before starting:

1. `NEXT_PUBLIC_NETWORK=testnet` and `NEXT_PUBLIC_ALGORAND_NETWORK=testnet` (and `ALGORAND_NETWORK=testnet` if set).
2. `DEMO_READ_ONLY` is unset or `false` (when `true`, badge-request writes return `503`).
3. `AUTH_SESSION_SECRET` is set (32+ chars; required in production for both admin sessions and `/api/student/badge-requests`, which otherwise fails closed with `503`).
4. `MC_WALLET_CALLBACK_BASE_URL` points to the reachable origin of this Next.js app (required in production; auto-detected in local dev) for mC Wallet. The Treasury sign-in QR (mC Manager) reads `MC_MANAGER_CALLBACK_BASE_URL` first, then `MC_WALLET_CALLBACK_BASE_URL`, then `NEXT_PUBLIC_PORTAL_URL` (LAN auto-detect only under `npm run dev`), and posts to `<origin>/api/auth/treasury/callback`. In a production build the origin must be https (for example `https://demo.metacampus.org`, no trailing path). If none is set, the Treasury sign-in dialog shows "MC_MANAGER_CALLBACK_BASE_URL is not set…" with **Retry** instead of a QR.
5. `NEXT_PUBLIC_MC_TOKEN_ASA_ID=773957514`. Then sign in as the super admin, open **Campuses** (`/university-admin/academics`), and use **Set Treasury** on the campus row to save the TestNet Treasury address (it is stored on the campus, and each change is recorded in its history). `CAMPUS_TREASURY_ADDRESSES` and `NEXT_PUBLIC_CAMPUS_TREASURY_ADDRESS` still work as env fallbacks for a campus with no stored address. If none is set, approve and seed show "Treasury not configured — super admin can set it in Campuses".
6. Admin sign-in is configured (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAIL_ALLOWLIST` or `SUPER_ADMIN_EMAIL_ALLOWLIST`, `ADMIN_CAMPUS_SCOPES` for non-super-admins, and `AUTH_ALLOWED_ORIGINS` or `GOOGLE_CALLBACK_URL`).

---

## 2. Build and launch both iOS apps in Xcode

Requirements on Mac: macOS 14+ and Xcode 16+ (iOS 17 SDK; `mC Badge Manager` also builds on Xcode 15+).

### 2a. `mC Wallet` (`657258e4`)

1. Copy `ios-prototype/Config/Algorand.local.xcconfig.example` to `ios-prototype/Config/Algorand.local.xcconfig` (gitignored) and set `BADGE_MANAGER_BASE_URL` to your `badge-manager-arc-69` origin. Keep `$()` between the slashes because `//` starts an xcconfig comment, for example:
   - Hosted: `BADGE_MANAGER_BASE_URL = https:/$()/demo.example.org`
   - Local Debug build: `BADGE_MANAGER_BASE_URL = http:/$()/192.0.2.10:3000`
   - (You can also edit the address inside the app later under **Requests** → **Badge Manager** gear icon.)
2. If you have not already done the one-time Xcode config wiring in `ios-prototype/Config/README.md`, set `Config/GoogleSignIn.xcconfig` as the base configuration and point `INFOPLIST_FILE` to `Config/mCWallet-Info-Debug.plist` (Debug) / `Config/mCWallet-Info.plist` (Release).
3. Open `ios-prototype/mC Wallet/mC Wallet.xcodeproj`, select the `mC Wallet` scheme and an iPhone Simulator or device, and press `Cmd+R`.
4. Confirm the network switcher is on **TestNet** (MainNet is locked).
5. Sign in and open **Profile** so the app generates its TestNet wallet in the iOS Keychain. Copy the student wallet address.
6. Fund the student wallet with TestNet ALGO (enough for opt-in minimum balance + fees, e.g. 1–2 ALGO) from the [Algorand TestNet dispenser](https://bank.testnet.algorand.network/) or `algokit dispenser fund --receiver <STUDENT_ADDR> --amount 2000000`.
7. In `badge-manager-arc-69` (`/university-admin`), make sure you have an active campus, at least one active course, and an active student record linked to that student wallet address (`POST /api/students/:id/link` or the dashboard form).

### 2b. `mC Badge Manager` (`c89d3685`)

1. Optional: copy `ios-prototype/Config/Local.xcconfig.example` to `ios-prototype/Config/Local.xcconfig` (gitignored) and set:
   - `MC_TREASURY_ADDRESS` to the TestNet Treasury address (so the **Treasury** tab reads live TestNet ALGO and mC Token balances from AlgoNode even in demo mode).
   - `MC_API_BASE_URL` to your `badge-manager-arc-69` origin (using `https:/$()/...` or `http:/$()/192.0.2.10:3000`).
2. Open `ios-prototype/mC Badge Manager/mC Badge Manager.xcodeproj`, select the `mC Badge Manager` scheme and an iPhone Simulator or device, and press `Cmd+R`.
3. Tap **Continue in demo mode** and run a quick check of the iOS admin demo:
   - **Treasury:** confirms live read-only TestNet ALGO and mC Token (ASA `773957514`) balances when `MC_TREASURY_ADDRESS` is set (or mock balances if left empty).
   - **Queue (mock mode):** open a request → **Record identity and wallet verified** → **Approve…** → confirm the two-step unsigned seal group (`[0] axfer` + `[1] afrz`) → test **Release unsigned seal group** or **Record seal** (once sealed, confirm release is no longer allowed).
   - **Settings:** note that mock data is the default until Institutional SSO lands; toggling **Use mock data** off with `MC_API_BASE_URL` set will hit the live API and receive `401` until SSO is available.

4. **Treasury sign-in setup on the phone (needed before Approve and Record seal on the web):** After the build installs, the app appears on the home screen as **mC Manager**. Open **Settings** → **Treasury sign-in** and put the campus Treasury account on the device in one of two ways:
   - **Import Treasury account…:** paste the campus Treasury account's 25-word recovery phrase and tap **Import**. Only the derived key is kept, in this device's Keychain.
   - **Create new Treasury account:** tap **Continue**, read the confirm step ("This account exists only on this device. It isn't backed up and has no recovery phrase you can write down. If this device is lost, wiped or replaced, the account is lost."), then tap **I understand, continue**. If an account is already on the device, also tap **Replace the existing account**. Copy the new address and fund it with TestNet ALGO from the [Algorand TestNet dispenser](https://bank.testnet.algorand.network/). The screen labels it a "TestNet test account". It works for a campus only after the super admin sets it as that campus's Treasury in **Campuses** (Step 1.5), and it still cannot be used to seal metaBADGES: the mC Token ASA `773957514` manager, freeze and clawback roles stay with the current holder until they are reassigned on chain, and Approve refuses with `409` ("This Treasury isn't the mC Token (ASA 773957514) freeze and clawback account, so it can sign in and manage campuses but can't seal metaBADGES. Set this campus's Treasury to the account that holds those roles.") until then. Such an account can still sign in with **Sign in with mC Badge Manager App (campus Treasury)** and manage the campuses that point at it. For this smoke test, use **Import Treasury account…** with the pinned campus Treasury.
   - Either way, the address shown under **Campus Treasury account** must match the campus Treasury address on the web. The app refuses to sign if it does not.
   - **mC Token opt-in:** in **Settings** → **Treasury sign-in**, the **mC Token** section shows **Opted in**, **Creator of mC Token**, or **Not opted in** with **Opt in to mC Token…**. If it says **Not opted in**, tap **Opt in to mC Token…** and confirm "This signs one opt-in transaction." (TestNet only). The account needs TestNet ALGO for the 0.1 ALGO minimum balance plus the fee.
5. **Treasury sign-in itself** happens from the portal when you reach Approve (Step 5.3). The QR can be scanned in the app with **Scan QR code** (Settings → Treasury sign-in) or the **Scan Treasury sign-in QR** button on the **Treasury** tab, or with the iPhone Camera app, which opens **mC Manager**. A pasted link also works (**Review sign-in**).

Google-only access (no Treasury sign-in) still covers campuses, courses, and viewing, recording and verifying badge requests.

**One Treasury for all campuses.** For now one Treasury account, the holder of the freeze and clawback roles of mC Token (ASA `773957514`) (today the pinned campus Treasury above), signs and writes for all of its campuses; per-campus roles are deferred. Campuses that issue metaBADGES point their Treasury at the account that holds those roles. One sign-in covers every campus with that Treasury. A Treasury account created on the device can sign in and manage its campuses, but can't seal metaBADGES.

   **Only scan a QR code you opened yourself.** Never sign a QR code that someone sent you: a login QR signs in the browser that opened it.

6. **Treasury-only login (optional check):** sign out, open `/auth/login` and choose **Sign in with mC Badge Manager App (campus Treasury)**. Pick the campus, then scan the QR with **mC Manager** (or copy the link and paste it with **Review sign-in**). The portal opens `/university-admin` with "Signed in as the Treasury of …". Expect: every campus whose Treasury is the signing account in **Campuses & Courses** (one sign-in covers all of them; campuses with another Treasury are not shown and stay denied); no **Add campus**, **Set Treasury** or campus **Archive**; courses can be added, edited and archived; **Approve…** and **Record seal** work without the separate Treasury dialog; **Manage Students** and **Campus Treasury** are not shown. If the phone holds an account that is no campus's Treasury, the page shows "This wallet isn't the Treasury for any campus." and no session is created.

Use the `/university-admin` web dashboard (with your live admin session) for the live TestNet campus actions in Steps 4–6 below.

---

## 3. Opt in to mC Token (`ASA 773957514`) in `mC Wallet`

1. In `mC Wallet`, open the **Assets** tab and expand **Wallet funds**.
2. Confirm the mC Token row shows `Not opted in to ASA 773957514`.
3. Tap **Opt in to mC**, then confirm with **Sign and opt in**.
4. Wait for confirmation and pull to refresh. Confirm the row updates to `ASA 773957514` with balance `0`.
   - **Optional negative check:** If you try to approve a request before opt-in, `/university-admin` refuses with `409`: *"The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again."*

---

## 4. File a metaBADGE request from `mC Wallet`

1. Open the **Requests** tab in `mC Wallet`.
2. Verify the configured **Badge Manager** address (gear icon) points to your `badge-manager-arc-69` origin.
3. Tap **Sign in with mC Wallet**, then tap **Approve and sign in**.
   - Confirm the status changes to **Signed in with mC Wallet**.
4. Tap **Load my badge requests** (if not loaded automatically). Confirm there is no opt-in warning banner for ASA `773957514`.
5. If the wallet is linked to more than one campus, pick the target campus; then tap **Request a metaBADGE**.
   - Expected: the request appears in the list as filed by you, stage `pending_verification`.
   - **Optional negative check:** Tapping **Request a metaBADGE** again while this request is still open returns `409`.

---

## 5. Verify, approve, and seal the first metaBADGE

In `badge-manager-arc-69` (`/university-admin`), signed in as an admin for that campus:

1. Open the **Badge Requests** queue and locate the student's request.
2. Click **Verify identity and wallet** (Google sign-in is enough).
3. Before **Approve…**, complete the Treasury sign-in. If the dashboard shows "Treasury sign-in needed to Approve and Record seal" with "Sign in with Badge Manager iOS as the campus Treasury", click **Sign in as campus Treasury** (or use the optional **Sign in as campus Treasury (optional)** step right after Google sign-in). Pick the campus if asked and click **Continue**. Scan the QR with **mC Manager** (**Scan QR code** or **Scan Treasury sign-in QR**) or with the iPhone Camera app. On the phone, confirm the **Confirm Treasury sign-in** screen shows the portal origin, campus, Treasury and TestNet, and reads "This signs a sign-in challenge only. No transaction is signed.", then tap **Sign in as this Treasury**. Expected: the browser shows "Signed in as the campus Treasury", and **Approve…** and **Record seal** are enabled for 15 minutes (this Google session and campus only). Without it, approve and record seal answer `403`.
4. Click **Approve…**, choose an active course, enter a term (e.g. `2026-Fall`), a positive integer **Session ASA** id, and one or more SLO lines (keep concise so the ARC-69 JSON note stays within 1024 bytes), then click **Approve and queue seal group**.
5. Click **Copy unsigned group** to copy the two base64 msgpack transactions:
   - `[0]` plain `axfer`: 1 unit of ASA `773957514` from Treasury → student, carrying the `arc69` / `metabadge/1` seal note.
   - `[1]` `afrz`: freezes the student's ASA `773957514` holding (`frozen = true`).
6. Sign and submit that atomic group on TestNet using the campus Treasury wallet (outside the app) and note the confirmed transaction id (`txId`).
7. Back in `/university-admin`, paste the `txId` and click **Record seal** (needs the Treasury sign-in; if 15 minutes have passed, sign in again).
   - Expected: status becomes `sealed` (if the indexer is still catching up, retry after a few seconds if you see `409` "not indexed yet").
   - Confirm the sealed metaBADGE cannot be released (`409`).

---

## 6. Check the freeze and sealed metaBADGE

1. **In `mC Wallet` (Assets tab):** pull to refresh.
   - Under **metaBADGES**, confirm the new metaBADGE appears. Tap it to verify the course, term, session ASA, and SLOs match what you approved.
   - Confirm the footer under **metaBADGES** reads: *"Your mC Token holding is sealed by your campus Treasury."*
   - Expand **Wallet funds** and confirm mC Token balance is `1`.
2. **In `mC Wallet` (Requests tab):** refresh and confirm the request stage is now `sealed`.
3. **On TestNet indexer / Lora:** check the student's holding directly:
   ```sh
   curl -s "https://testnet-idx.algonode.cloud/v2/accounts/<STUDENT_ADDR>/assets?asset-id=773957514"
   ```
   Confirm `"amount": 1` and `"is-frozen": true`.

---

## 7. Issue a second metaBADGE (clawback-authority path, no unfreeze)

With the student's ASA `773957514` holding already frozen:

1. **File a second request** in `mC Wallet` (**Requests** → **Request a metaBADGE**). Because the first request is `sealed`, the new request succeeds (`201`).
2. **Verify and approve** in `/university-admin` (if the Treasury sign-in has expired, sign in again as in Step 5.3; then pick a second course or term, enter a session ASA and SLOs, and click **Approve and queue seal group**).
   - Because the student's holding is already frozen, the server automatically builds the two-transaction **clawback-authority** seal group (see [`docs/second-badge-transfer.md`](second-badge-transfer.md)):
     - `[0]` `axfer` with `sender` = Treasury (as clawback), `assetSender` = Treasury, `receiver` = student, `amount` = `1`, carrying the new `metabadge/1` seal note.
     - `[1]` `afrz` on the student's holding with `frozen = true`.
   - The student's holding is **never unfrozen**.
3. **Sign and submit** the second atomic group on TestNet with the Treasury wallet, then paste its `txId` in `/university-admin` and click **Record seal** (needs the Treasury sign-in, as for the first metaBADGE).
4. **Confirm on chain and in `mC Wallet`:**
   - Indexer lookup for `<STUDENT_ADDR>` / ASA `773957514` shows `"amount": 2` and `"is-frozen": true`.
   - Pull to refresh **Assets** in `mC Wallet`: both sealed **metaBADGES** appear under **metaBADGES**, each opens with its own course/term/session ASA/SLOs, and the holding remains sealed by the campus Treasury.

---

## Pass criteria

- [ ] Both Xcode builds (`mC Wallet` `657258e4` and `mC Badge Manager` `c89d3685`) compile and launch cleanly on TestNet.
- [ ] Student opts in to ASA `773957514` in `mC Wallet` with Keychain signing.
- [ ] Student signs in with `mC Wallet` and files an off-chain request against `badge-manager-arc-69` (0.1.7).
- [ ] First metaBADGE seals via `[0] axfer` + `[1] afrz`, indexer reports `amount: 1` and `is-frozen: true`, and `mC Wallet` displays the sealed metaBADGE and sealed-holding footer.
- [ ] Second metaBADGE seals via Treasury clawback-authority `[0] axfer` (`assetSender` = Treasury) + `[1] afrz` without unfreezing, indexer reports `amount: 2` and `is-frozen: true`, and both metaBADGES appear in `mC Wallet`.
