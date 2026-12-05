# Cut 1 Proof Run Checklist (`QA-04`)

Scripted mainnet proof run on the rehearsal squadron. This file defines the exact order of steps per live venue, what is observed on chain at each step, which signature each step yields, the ledger balance tolerances from `docs/video/demo-ledger.md`, and the post-run commands that build and verify `proof/cut1/signatures.json`.

## Rehearsal Squadron (Pinned On-Chain Identities)

| Field | Value |
|---|---|
| Multisig | `87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt` |
| Vault 0 PDA | `H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE` |
| Vault 0 USDC ATA | `Dpe2QQEV44eQ8Z5j92Dxmz1Y4jR52Wsy6pi4uVo8HN3n` |
| Voter 1 (Initiate + Vote + Execute) | `Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1` |
| Voter 2 (Initiate + Vote + Execute) | `EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH` |
| Agent (Initiate-only) | `GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa` |
| Threshold | `2` |
| Time lock | `60` seconds |
| Config authority | `null` (autonomous) |
| Two independent public RPCs | `https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com` |

## Live Venues in Cut 1

Venue eligibility is governed by `packages/venues/src/gates.ts` (`VENUE_GATES`) and the gate rule in `PLAN.md` sections 1.1, 5.3, and 8.1:

| Venue | Gate File | Gate Status | Package Proof | Settlement | Cut 1 Rehearsal Role |
|---|---|---|---|---|---|
| **Jupiter Perps** (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`) | `proof/gates/j1.json` (`G-J1`) | PASS | `proof/ven02.json` (`VEN-02b` PASS on rehearsal squadron) | `keeper` (`IncreasePosition4` / `DecreasePosition4`) | **Primary live venue** (wired in web app and `WEB-14` driver; required in `proof/cut1/signatures.json`). Ledger rows `R-02` (open) and `R-03` (close), plus optional standing short `R-10`. |
| **Phoenix Perps** (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` / Ember `EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy`) | `proof/gates/x1b.json` (`G-X1b`) | PASS (`G-X1a` PASS, `VEN-07` & `A-20` merged) | `proof/ven07.json` (`VEN-07b` PASS on R1) | `sync` (IOC `PlaceMarketOrder`, `keeperFill: null`) | **Live package/gate venue**; runs on the rehearsal squadron once the rehearsal vault trader PDA is onboarded via the `G-X1a` builder API path (and registered in the run). Ledger rows `R-07` (deposit), `R-08` (open/close), `R-09` (withdraw). |
| **Percolator** (`EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB`) | `proof/gates/p1.json` (`G-P1`) | PASS (bilateral path) | `proof/ven04.json` (`VEN-04b` PASS bilateral on R1) | `sync` (`Trade` op 11 / `TradeWithMatcher` op 23, `keeperFill: null`) | **Experimental proof beat**; AMM matcher refuses inventory-increasing closes while BTC `adlShort < 1e9`, so a rehearsal round-trip runs either via bilateral op 11 with a counterparty portfolio or via AMM op 23 if `closePath` opens on chain. Ledger rows `R-04` (open), `R-05` (close), `R-06` (withdraw + `CloseAccount`). |

## Rehearsal Ledger Basis and Fee Tolerances

Reference ledger: `docs/video/demo-ledger.md` (Rehearsal squadron, rows `R-01` through `R-10`).

- **Starting state (`R-01` -> post-`VEN-02b`):** `R-01` funded vault 0 with `0.5000 SOL` (`500000000` lamports) and `25.000 USDC` (`25000000` raw). `VEN-02b` already created and reused the Jupiter SOL-short Position PDA `CpGsyjyWLLP9FsTrAQz6EzrQi9QueLvAF8czSG2QUojX` (`0.00174752 SOL` rent already paid, leaving `498252480` lamports and `24977226` raw USDC in vault 0).
- **Expected Jupiter round-trip (`R-02` + `R-03`):**
  - Open short (`R-02`): 50% SOL hedge ratio (rehearsal sizing: up to `0.25 SOL` / `$32.50` at reference price or `$11–$25` at live SOL spot within `WEB-14` spend cap `--max-position-usd 25.00`), collateral `10.00–11.00 USDC`, open fee `6 bps` of notional taken from collateral, temporary request rent `~0.00372–0.005 SOL` held between execute and keeper fill and refunded at fill.
  - Close whole short (`R-03`): `entirePosition = true`, close fee `6 bps` of notional + borrow/impact + mark movement across the 60 s time lock, collateral returned to vault 0 USDC ATA, request rent refunded.
- **Stated verification tolerances (`signatures.schema.json` -> `ledger.tolerance`):**
  - `maxSolLossLamports`: `"15000000"` (`0.015 SOL` — covers zero net SOL loss when Jupiter Position PDA is reused, `0.0024 SOL` if newly created, and up to `0.010 SOL` if Phoenix trader account rent is incurred).
  - `maxUsdcLossRaw`: `"1000000"` (`1.00 USDC` — matches `WEB-14` `DEFAULT_CAPS.maxNetUsdcLossRaw`; covers expected ~`0.02–0.04 USDC` Jupiter open/close fees plus any Percolator/Phoenix fees and 60 s mark drift).
  - Signer wallets pay their own network fees (`~0.000055 SOL` per tx) and Squads proposal/transaction rents (`~0.0037 SOL` per proposal, reclaimable to vault 0 via `vault_transaction_accounts_close`).

## Pre-Flight Checks (Before Starting Any Live Run)

1. Confirm `proof/gates/j1.json` (and `x1b.json` / `p1.json` for additional venues) are `PASS` on the release commit.
2. Read the rehearsal squadron on two independent RPC endpoints (`readVerified`) and confirm:
   - `threshold === 2`, `timeLockSec === 60`, `configAuthority === null`.
   - Vault 0 SOL >= `0.10 SOL` (`100000000` lamports) and Vault 0 USDC >= `11.00 USDC` (`11000000` raw).
   - Voter 1 SOL >= `0.015 SOL`, Voter 2 SOL >= `0.005 SOL`.
   - Zero non-stale `draft`, `active`, or `approved` proposals in flight.
   - Zero open perp positions on vault 0.
3. Verify `WEB-14` `--mode read` and `--mode dry` pass on the deployed site before running `--mode live`.

---

## Venue 1: Jupiter Perps (`jupiter`, Required Cut 1 Live Loop)

Driver: `apps/web/integration/cut1/driver.ts` (`--mode live`, run via `ops/run-box/web-int.sh`).

| Step | Action | Signer | Observed On Chain | Signature Yielded |
|---|---|---|---|---|
| **J-0** | Pre-flight snapshot | None (read-only, 2 RPCs) | Multisig `transactionIndex = k`, vault SOL and USDC balances recorded in `run.preflight.balances`, zero open Jupiter positions. | None |
| **J-1** | **Open create** (`R-02`, proposal `#k+1`) via S20 Hedge planner -> hold-to-confirm | Voter 1 | `SQDS4...` `vault_transaction_create` + `proposal_create` (and optionally bundled `proposal_approve` if `alsoApprove` is active). Decoded inner `VaultMessage` contains exactly one `PERPHjG...` `createIncreasePositionMarketRequest`: `owner = H8vt...`, `market = SOL`, `side = short`, `position = CpGsy...`, positive `sizeUsd` <= cap, USDC collateral <= cap. Proposal `#k+1` is `Active` (with Voter 1 in `approved` if bundled). | `venues[jupiter].create` (`role: "open.create"`, `bundledApprove: true|false`) |
| **J-2** | **Open approve 1** (skip if bundled in J-1) | Voter 1 | `SQDS4...` `proposal_approve` on Proposal PDA `#k+1`; `approved` contains Voter 1. | `venues[jupiter].approvals[0]` (only if not bundled in J-1) |
| **J-3** | **Open approve 2** via S10/S11 hold-to-approve | Voter 2 | `SQDS4...` `proposal_approve` on Proposal PDA `#k+1` by distinct member Voter 2. `approved.length === 2 >= threshold`; Proposal transitions `Active -> Approved` with `approvedTimestamp`. | `venues[jupiter].approvals[]` (`role: "open.approve"`) |
| **J-4** | **Open time lock** | None | Wait >= `60 s` past `approvedTimestamp` until `Clock.unixTimestamp >= approvedTimestamp + 60`. | None |
| **J-5** | **Open execute** via S11 hold-to-execute | Voter 1 or Voter 2 | `SQDS4...` `vault_transaction_execute` on Proposal `#k+1` -> CPI `PERPHjG...` `createIncreasePositionMarketRequest`. Proposal status becomes `Executed`; `PositionRequest` PDA + ATA created; collateral USDC debited from vault USDC ATA; request rent held from vault SOL. | `venues[jupiter].execute` (`role: "open.execute"`) |
| **J-6** | **Open keeper fill** (within 45 s) | External Jupiter keeper | `PERPHjG...` `increasePosition4` signed by external keeper (not a squadron member/vault) referencing `JUPITER_POOL`, the exact `PositionRequest` PDA from J-5, and Position PDA `CpGsy...`. Position account shows `owner === H8vt...`, `sizeUsd > 0`, `collateralUsd > 0`; request PDA closed and request rent refunded to vault SOL; position renders on S19. | `venues[jupiter].keeperFill` (`role: "open.keeperFill"`) |
| **J-7** | **Close create** (`R-03`, proposal `#k+2`) via S19 Close sheet -> hold-to-confirm | Voter 1 | `SQDS4...` `vault_transaction_create` + `proposal_create` (plus optional bundled `proposal_approve`). Decoded inner `VaultMessage` contains exactly one `PERPHjG...` `createDecreasePositionMarketRequest` with `entirePosition = true`, `owner = H8vt...`, `position = CpGsy...`, `side = short`, `market = SOL`. | `venues[jupiter].close.create` (`role: "close.create"`) |
| **J-8** | **Close approve 1** (skip if bundled in J-7) | Voter 1 | `SQDS4...` `proposal_approve` on Proposal PDA `#k+2`. | `venues[jupiter].close.approvals[0]` (if not bundled) |
| **J-9** | **Close approve 2** via S10/S11 hold-to-approve | Voter 2 | `SQDS4...` `proposal_approve` on Proposal PDA `#k+2` by distinct member Voter 2. Proposal transitions `Active -> Approved`. | `venues[jupiter].close.approvals[]` (`role: "close.approve"`) |
| **J-10** | **Close time lock** | None | Wait >= `60 s` past `approvedTimestamp`. | None |
| **J-11** | **Close execute** via S11 hold-to-execute | Voter 1 or Voter 2 | `SQDS4...` `vault_transaction_execute` on Proposal `#k+2` -> CPI `PERPHjG...` `createDecreasePositionMarketRequest`. Proposal status becomes `Executed`; close `PositionRequest` PDA created; request rent held from vault SOL. | `venues[jupiter].close.execute` (`role: "close.execute"`) |
| **J-12** | **Close keeper fill** (within 45 s) | External Jupiter keeper | `PERPHjG...` `decreasePosition4` signed by external keeper referencing `owner = H8vt...`, `JUPITER_POOL`, the exact close `PositionRequest` PDA from J-11, and Position PDA `CpGsy...`. Position `sizeUsd === 0`; USDC collateral less fees returned to vault USDC ATA; request rent refunded to vault SOL; S19 shows empty positions. | `venues[jupiter].close.keeperFill` (`role: "close.keeperFill"`) |
| **J-13** | Post-flight snapshot | None (read-only, 2 RPCs) | Vault SOL and USDC balances recorded in `run.postflight.balances`; zero open Jupiter positions; net loss within stated ledger tolerances. | None |

---

## Venue 2: Phoenix Perps (`phoenix`, Live Gate/Package — Rows `R-07` to `R-09`)

Included when the rehearsal vault trader PDA (`phoenixTraderAddress(H8vt..., 0, 0)`) is onboarded via the `G-X1a` builder API path and a Phoenix rehearsal journal is produced.

| Step | Action | Signer | Observed On Chain | Signature Yielded |
|---|---|---|---|---|
| **X-0** | Trader onboarding (`G-X1a` path) | Onboarder + payer (off-curve authority = vault) | Phoenix Trader PDA exists on chain with `authority === H8vt...` and trading capability mask enabled. | Recorded in onboarding receipt |
| **X-1** | **Deposit** (`R-07`, auxiliary proposal) | Voter 1 create (+ approve), Voter 2 approve, execute after 60 s lock | `SQDS4...` execute CPI -> `EMBERpY...` `EmberDeposit` (5.00 USDC) + `EtrnLz...` `DepositFunds` (5.00 USDC). Vault USDC drops by `5000000` raw; trader margin increases. | `venues[phoenix].auxiliary[deposit]` (`create`, `approvals[]`, `execute`) |
| **X-2** | **Open create -> approve 1 -> approve 2 -> 60 s lock -> execute** (`R-08a`) | Voter 1, Voter 2 | Decoded inner `EtrnLz...` `PlaceMarketOrder` (IOC, Ask, `0.01 SOL`, `orderFlags = None`, `side = short`). Execute fills synchronously in the execute transaction; trader account holds short `0.01 SOL`. `keeperFill` is `null`. | `venues[phoenix].create`, `approvals[]`, `execute`, `keeperFill: null` |
| **X-3** | **Close create -> approve 1 -> approve 2 -> 60 s lock -> execute** (`R-08b`) | Voter 1, Voter 2 | Decoded inner `EtrnLz...` `PlaceMarketOrder` (IOC, Bid, `0.01 SOL`, `orderFlags = ReduceOnly`, `side = short`). Execute fills synchronously; trader position returns to flat. `keeperFill` is `null`. | `venues[phoenix].close.{create, approvals[], execute}`, `keeperFill: null` |
| **X-4** | **Withdraw** (`R-09`, auxiliary proposal) | Voter 1 create (+ approve), Voter 2 approve, execute after 60 s lock | `SQDS4...` execute CPI -> SPL `Approve` (`PHOENIX_EMBER_STATE`) + `WithdrawFunds` + `EmberWithdraw`. ~`4.99 USDC` returned to vault USDC ATA. | `venues[phoenix].auxiliary[withdraw]` (`create`, `approvals[]`, `execute`) |

---

## Venue 3: Percolator (`percolator`, Experimental Proof Beat — Rows `R-04` to `R-06`)

Included only when a verified close path is active (AMM BTC `adlShort >= 1e9`, or bilateral op 11 counterparty portfolio prepared as in `G-P1` / `VEN-04b`).

| Step | Action | Signer | Observed On Chain | Signature Yielded |
|---|---|---|---|---|
| **P-1** | **Open create -> approve 1 -> approve 2 -> 60 s lock -> execute** (`R-04`) | Voter 1, Voter 2 (+ counterparty co-signer if bilateral op 11) | Inner message (`ephemeralSigners = 1`, E0): `createAccount(vault -> E0, 976 B)` + `InitPortfolio(owner = H8vt...)` + `DepositCollateral(3.00 USDC)` + `TradeWithMatcher` op 23 (or bilateral `Trade` op 11) `0.0001 BTC` short. Outer execute prelude runs `RefreshLeg`. E0 `owner@56 === H8vt...`, short BTC leg open synchronously. `keeperFill` is `null`. | `venues[percolator].create`, `approvals[]`, `execute`, `keeperFill: null` |
| **P-2** | **Close create -> approve 1 -> approve 2 -> 60 s lock -> execute** (`R-05`) | Voter 1, Voter 2 (+ counterparty if bilateral) | Decoded `perp.close` (`0.0001 BTC` short) with outer `RefreshLeg` prelude. Execute closes leg synchronously (`legCount === 0`). `keeperFill` is `null`. | `venues[percolator].close.{create, approvals[], execute}`, `keeperFill: null` |
| **P-3** | **Exit: withdraw + close portfolio** (`R-06`, auxiliary proposal) | Voter 1, Voter 2 | `WithdrawCollateral(exact capital)` + `CloseAccount(E0 -> H8vt...)`. Portfolio rent (`~0.00768 SOL`) and `~2.98 USDC` return to vault 0. | `venues[percolator].auxiliary[exit]` (`create`, `approvals[]`, `execute`) |

---

## Operator Commands After the Live Pass

1. **Collect** the completed driver journal(s) into `proof/cut1/signatures.json` and record the file hash (uses two independent keyless public RPCs only when resolving missing keeper fill `slot`/`signer` metadata from a `WEB-14` journal):

```bash
node tools/proof/cut1/collect.mjs \
  --journal <path-to-live-journal.json> \
  --out proof/cut1/signatures.json \
  --hash-file tools/proof/cut1/signatures.sha256 \
  --resolve-rpc
```

For multiple live venues, pass `--journal <path>` once per venue journal.

2. **Verify** `proof/cut1/signatures.json` against both independent public mainnet RPC endpoints (read-only, no API key, HTTP 429 exponential backoff):

```bash
node tools/proof/cut1/verify.mjs proof/cut1/signatures.json \
  --hash-file tools/proof/cut1/signatures.sha256
```

3. **Run the repository verifier** (offline and live):

```bash
npm run verify -- --offline
npm run verify
```

### RPC Request Budget

- **Per-venue verify budget (Jupiter, 8–10 unique signatures):** `2` (`getSignatureStatuses`, batched) + `2 × N` (`getTransaction` finalized on 2 endpoints) + `2` (`getMultipleAccounts` for multisig + proposals) = **`20–24` requests** (default hard cap `--max-requests 80` accommodates all 3 venues plus 429 retry headroom).
- **Read-only live self-test budget (3 signatures):** `2 + 6 + 2 = 10` requests (hard cap `--max-requests 40`).
- **Endpoints (keyless, independent):** `https://api.mainnet-beta.solana.com` and `https://solana-rpc.publicnode.com`.
