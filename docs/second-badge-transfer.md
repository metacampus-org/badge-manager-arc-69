# Second and later metaBADGES: how the mC Token unit reaches a frozen holding

A metaBADGE is 1 unit of the TestNet mC Token ASA `773957514`, sent from the campus Treasury. The seal group freezes the student's mC Token holding after the transfer. A frozen holding cannot receive a normal asset transfer, so a student's second (or later) metaBADGE needs a different transfer.

## Decision: Option B, a clawback-authority transfer

For a later metaBADGE, transaction `[0]` of the seal group is an `axfer` sent by the Treasury **as the mC Token clawback account**, with `assetSender` = Treasury and `receiver` = the student. Transaction `[1]` stays the same `afrz` (frozen = true) on the student's holding. The seal note is on `[0]` in both cases.

| Path | When | `[0]` | `[1]` |
| --- | --- | --- | --- |
| `axfer` (first metaBADGE) | the student's holding is not frozen and no other active issuance exists for that wallet | `axfer` Treasury → student, 1 unit, seal note | `afrz` student holding, frozen = true |
| `clawback` (later metaBADGE) | the student's holding is frozen, or the wallet already has another active (`seal_queued` or `sealed`) issuance of mC Token | `axfer` sender = Treasury (clawback), `assetSender` = Treasury, receiver = student, 1 unit, seal note | `afrz` student holding, frozen = true |

The rejected alternative was **Option A**: a group of three, unfreeze → transfer → refreeze.

### Why Option B

- **The holding is never unfrozen.** Option A has to set the student's holding to unfrozen inside the group. Even though an atomic group either fully applies or does nothing, the group itself contains an "unfreeze" step, which is exactly the kind of step a reviewer should not have to reason about for an issuance.
- **One transfer, same shape as the first badge.** Both paths are the same two-transaction group (`axfer` with the note, then `afrz`). Option A would add a third transaction, a third fee and a different group shape for `/sealed` to verify.
- **The Treasury already holds the role.** mC Token's clawback account is the Treasury, and approve checks that (freeze and clawback must both be the Treasury, or approve returns `409`). No asset reconfiguration is needed.
- **The `afrz` still applies.** Freezing a holding that is already frozen is allowed; it simply sets frozen = true again, so the group is identical in both paths apart from `assetSender`.

### Checked against Algorand and algosdk 3.5.2

- **Protocol (go-algorand, `ledger/apply/asset.go`, `AssetTransfer`):** when `AssetSender` is set, the transaction sender must equal the asset's clawback address, the source becomes `AssetSender`, and the transfer is marked as a clawback. A clawback transfer bypasses the frozen check on both the source holding (`takeOut`) and the receiver holding (`putIn`). There is no rule that `AssetSender` must differ from the sender, so the Treasury can claw from its own holding. The receiver must still have opted in (`putIn` fails with "must optin" otherwise), and a clawback cannot close out a holding.
- **`AssetFreeze`:** sets the holding's frozen flag to the given value; it does not fail when the holding is already frozen.
- **algosdk 3.5.2:** `makeAssetTransferTxnWithSuggestedParamsFromObject({ sender, receiver, amount, assetIndex, assetSender, note, suggestedParams })` builds the clawback transfer; `assetSender` is kept through `encodeUnsignedTransaction` / `decodeUnsignedTransaction` (covered by `scripts/admin/check-badge-issuance.ts`).
- **Indexer:** for a clawback transfer, `asset-transfer-transaction.sender` is the account the unit was taken from. `/sealed` uses it to check that a planned clawback transfer took the unit from the Treasury, and that a planned plain transfer is not a clawback transfer.

## How the app picks the path

On approve (after the MainNet guard and before anything is stored) the app reads mC Token from algod, read-only:

1. the asset's freeze and clawback accounts (both must be the Treasury, otherwise `409`);
2. the student's holding: a missing holding means the wallet has not opted in, which returns `409` "The student wallet has not opted in to mC Token (ASA 773957514). Ask the student to opt in, then approve again.";
3. the Treasury's holding: it must hold at least 1 unit, otherwise `409`.

If the student's (or the Treasury's) holding is frozen, the clawback path is used. Inside the approve transaction the app also switches to the clawback path when the same wallet already has another active issuance of mC Token, because once that one is signed the holding is frozen. On Postgres, approve takes an advisory lock on the student wallet, so two approvals for the same student pick their paths one at a time.

If algod cannot be reached, approve returns `503` and stores nothing.

### Two pending metaBADGES for one student

The first queued group is a plain transfer and the second is a clawback transfer. Signing them in approval order works. If the second one is signed first, the student's holding becomes frozen and the first (plain) group then fails on chain as a whole, with no partial effect. In that case release the first issuance and approve its request again; the new group uses the clawback path.

## What clawback is used for

Only as the Treasury's transfer mechanism for a student's later metaBADGES. The app has no screen, route or wording for moving a sealed metaBADGE away from a student. metaBADGES are not taken back, a sealed metaBADGE cannot be released, and deleting is not permitted. Account recovery is pending next release. Issuance is TestNet only; MainNet is not supported in this release.

## Requests recorded before this change

Badges approved before requests moved off chain have an issuance row but no `badge_requests` row, so one of them that is released after this change cannot be approved again. Handling those is pending next release.
