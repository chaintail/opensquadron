# Cut 1 Web Integration Driver (`WEB-14`)

Playwright integration driver and `run-box` runner for the Cut 1 end-to-end path on the deployed
OpenSquadron web site (`https://app.opensquadron.com`) against the rehearsal squadron
(`87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt`).

## Files

| Path | Role |
|---|---|
| `driver.ts` | Playwright driver supporting `--mode read`, `--mode dry`, `--mode live`, and `--mode list-check` |
| `config.ts` | Rehearsal defaults, hard spend-cap ceilings, CLI parser, env allow-list, redaction |
| `caps.ts` | Exact-decimal position cap, lamports/USDC outflow caps, pre-flight and post-flight checks |
| `journal.ts` | Crash-safe atomic journal written before and after every wallet approval, resume planner |
| `wallet-guard.ts` | Local wire-transaction decoder (`@opensquadron/txcheck`, `@opensquadron/decode`, `@opensquadron/venue-jupiter`) and guarded Wallet-Standard bridge |
| `chain.ts` | Two-endpoint `readVerified` ground-truth reads, pre-flight, post-flight, Jupiter keeper settlement polling |
| `read-checks.ts` | Pure helpers for the read walk and preflights: S19 row test id and account-set comparison (missing/extra/duplicated by address), S05 net SOL expectation (vault SOL + signed SOL perp sizes, tolerance 0.001 SOL), bounded stale-oracle retry of read-only chain reads |
| `read-checks.test.ts` | Offline tests for `read-checks.ts` |
| `remote.sh` | Box-side runner executed on `run-box` by `ops/run-box/web-int.sh` |
| `cut1.test.ts` | Offline unit suite covering argument checks, journal/resume, caps, wallet refusal cases, and redaction |
| `ops/run-box/web-int.sh` | Local entrypoint that syncs the worktree to `run-box`, forwards allow-listed env vars over SSH stdin, and prints one `WEB-INT ...` summary line |

## Modes

1. **`--mode read`** (no wallet keys, zero signatures):
   - Connects an ephemeral in-memory non-member keypair that refuses all signing requests.
   - Opens the deployed site with Cloudflare Access headers attached strictly to same-origin requests.
   - Selects the rehearsal squadron on S03, walks S05 Overview, S12 Members, S06 Assets, S09/S10 Proposals, S19 Positions, and S20 Hedge planner, and compares what the site renders against direct two-endpoint chain reads.
2. **`--mode dry`** (no secret keys, zero signatures):
   - Connects Member 1's real public key (`Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1`) behind a dry-run signer stub that ALWAYS refuses to sign.
   - Runs S20 Hedge planner through quote, Create proposal, and hold-to-confirm up to `solana:signTransaction`.
   - Decodes the exact wire message with `@opensquadron/txcheck`, `@opensquadron/decode`, and `@opensquadron/venue-jupiter`, verifies it against the planned Jupiter SOL short on the rehearsal squadron, records the message hash and wording, refuses to sign, and confirms zero `sendTransaction` requests leave the browser.
3. **`--mode live`** (real funds, operator-initiated only):
   - Runs the full Cut 1 path twice in a row (`--runs 2` default): hedge planner -> create proposal -> two member approvals -> 60 s time lock -> execute -> keeper fill -> position verified on S19 -> close proposal -> two approvals -> 60 s time lock -> execute -> keeper fill -> position cleared on S19.
   - Refuses to start without `--i-understand-real-funds`, explicit spend caps (`--max-position-usd`, `--max-lamports`, `--max-usdc`), a fresh or resumable `--journal`, and all three key file env vars (`OSQ_MEMBER1_KEY_FILE`, `OSQ_MEMBER2_KEY_FILE`, `OSQ_RENT_PAYER_KEY_FILE`).
4. **`--mode list-check`** (no keys, zero signatures, read-only; `list-check.ts`):
   - `--multisig <address>` (required), `--member <address>` (optional), `--signature <create signature>` (optional).
   - Reads the squadron account from both endpoints, then opens S03 as `--member` (a wallet that refuses every signature). With `--member`, checks that "Find with my key" lists the squadron.
   - Writes the book S04 leaves after a create (added, opened, pending with `--signature`), loads S03 and waits for `s03-row-<multisig>` with its `/s/<multisig>` link, then once more after a full reload.
   - The report's `site.reads` records every RPC read on the screen: host, method, error, context slot, and whether the squadron account was present. Fails if the wallet was asked to sign or a `sendTransaction` left the browser.
   - `ops/run-box/web-int.sh <worktree> list-check -- --mode list-check --multisig <address> --member <address>`

Offline tests (no browser, no RPC): `node --test apps/web/integration/cut1/read-checks.test.ts apps/web/integration/cut1/cut1.test.ts apps/web/integration/cut1/list-check.test.ts apps/web/integration/cut1/create/create.test.ts`.

A stale Jupiter oracle during the dry preflight or the live preflight (`runLivePreflight`, before any
journal write or signature) is re-read up to 6 times, 5 s apart; still stale after that fails the step
with `oracle stale for N s`. No other error is retried, and no signing or sending step is ever retried.

## Environment Variables (Fixed Allow-List)

Only these variables are forwarded by `ops/run-box/web-int.sh` to `run-box`:

| Variable | Required in | Purpose |
|---|---|---|
| `CF_ACCESS_CLIENT_ID` | Deployed site behind Access | Cloudflare Access service token ID (`CF-Access-Client-Id`, same-origin only) |
| `CF_ACCESS_CLIENT_SECRET` | Deployed site behind Access | Cloudflare Access service token secret (`CF-Access-Client-Secret`, same-origin only) |
| `OSQ_BASE_URL` | Optional | Deployed site origin (default `https://app.opensquadron.com`) |
| `OSQ_MULTISIG` | Optional | Target multisig address (default `87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt`) |
| `OSQ_RPC_PRIMARY` | Optional | First RPC endpoint for two-endpoint comparison (default `<base-url>/v1/rpc`) |
| `OSQ_RPC_SECONDARY` | Optional | Second independent RPC endpoint (default `https://solana-rpc.publicnode.com`) |
| `OSQ_MEMBER1_PUBKEY` | Optional | Override Member 1 public key in dry/live mode |
| `OSQ_MEMBER2_PUBKEY` | Optional | Override Member 2 public key in dry/live mode |
| `OSQ_MEMBER1_KEY_FILE` | `live` | Path on `run-box` to Member 1 Solana keypair JSON file |
| `OSQ_MEMBER2_KEY_FILE` | `live` | Path on `run-box` to Member 2 Solana keypair JSON file |
| `OSQ_RENT_PAYER_KEY_FILE` | `live` | Path on `run-box` to rent-payer Solana keypair JSON file (may match Member 1) |
| `OSQ_INT_TIMEOUT` | Optional | Remote driver timeout in seconds (default `1200`) |
| `OSQ_WEB_CPUS` | Optional | Systemd user-scope CPU quota on `run-box` (default `6`) |
| `OSQ_LOCK_WAIT` | Optional | Lock wait limit on `run-box` in seconds (default `1800`) |
| `OSQ_MIN_FREE_GIB` | Optional | Minimum free disk on `run-box` in GiB (default `20`) |

### How Environment Variables Reach `run-box`

1. `ops/run-box/web-int.sh` iterates over the fixed allow-list and streams set variables as NUL-delimited `KEY\0VALUE\0` records using bash's builtin `printf` directly into the SSH stdin pipe. Because `printf` is a shell builtin and pipes use kernel memory buffers, no secret is written to disk on either machine and no secret appears in command lines, `ps`, or logs.
2. On `run-box`, `apps/web/integration/cut1/remote.sh` drains stdin into a shell associative array, re-validates every key against the same allow-list, closes stdin, runs `npm ci` and Chromium setup without those variables exported, and exports them only inside the single subshell that executes `node apps/web/integration/cut1/driver.ts`.
3. In the browser, Access headers are attached via Playwright `context.route` only when `new URL(request.url()).origin === baseOrigin`, never to third-party RPC hosts. Playwright trace capture is disabled so request headers are never written into trace archives.

## Spend Caps and Hard Ceilings

Every cap uses exact decimal strings or raw integer units (`U64` / `bigint`). Even if an operator passes larger CLI values, the driver refuses any cap above its hard ceiling:

| Flag | Default / Recommended (`live`) | Hard Ceiling | Enforces |
|---|---|---|---|
| `--max-position-usd` | `25.00` | `100.00` | Maximum Jupiter SOL short notional per run |
| `--max-lamports` | `30000000` (0.03 SOL) | `50000000` (0.05 SOL) | Maximum total lamports moved across vault + members (+ distinct rent payer) per run |
| `--max-usdc` | `15000000` (15.00 USDC) | `20000000` (20.00 USDC) | Maximum raw USDC (6 decimals) collateral moved per run |
| `--max-net-usdc-loss` | `1000000` (1.00 USDC) | `2000000` (2.00 USDC) | Maximum net USDC loss after close per run |
| `--max-priority-fee` | `20000` lamports | `50000` lamports | Maximum priority fee per signed transaction |

Pre-flight also refuses to start if vault SOL (`< 0.10 SOL`), vault USDC (`< 11.00 USDC`), Member 1 SOL (`< 0.015 SOL`), or Member 2 SOL (`< 0.005 SOL`) are below minimum, or if another non-stale proposal of the rehearsal squadron is already in flight.

## Operator Commands

### 1. Read pass against the deployed site

```bash
set -a
. /home/claude/.secrets/opensquadron/access-service-token.env
set +a
ops/run-box/web-int.sh /home/claude/code/opensquadron-wt/WEB-14 cut1-read --mode read
```

### 2. Dry pass against the deployed site (refuses to sign)

```bash
set -a
. /home/claude/.secrets/opensquadron/access-service-token.env
set +a
ops/run-box/web-int.sh /home/claude/code/opensquadron-wt/WEB-14 cut1-dry --mode dry
```

### 3. Live pass (two full open + close cycles on real funds)

Ensure the keypair JSON files exist on `run-box` with `0600` permissions (never commit them or pass key bytes in env vars):

```bash
set -a
. /home/claude/.secrets/opensquadron/access-service-token.env
set +a
OSQ_MEMBER1_KEY_FILE=/home/ops/.secrets/opensquadron/rehearsal-voter-1.json \
OSQ_MEMBER2_KEY_FILE=/home/ops/.secrets/opensquadron/rehearsal-voter-2.json \
OSQ_RENT_PAYER_KEY_FILE=/home/ops/.secrets/opensquadron/rehearsal-voter-1.json \
ops/run-box/web-int.sh /home/claude/code/opensquadron-wt/WEB-14 cut1-live \
  --mode live \
  --runs 2 \
  --i-understand-real-funds \
  --max-position-usd 25.00 \
  --max-lamports 30000000 \
  --max-usdc 15000000 \
  --journal cut1-live-run1.json
```

Relative `--journal` names resolve to `run-box:~/opensquadron-ci/web-int-<name>/journals/<file>`
(outside `src/`, so `rsync --delete` never deletes an in-flight journal). A redacted copy is also
fetched back to `<log without .log>.out/journal.json`.

## Resuming After an Interruption

Re-run the exact same live command with the same `--journal` filename:

- Steps recorded as `confirmed` or `skipped_bundled` are skipped automatically and never sent twice.
- If the run stopped after writing `pending_sign` or `signed` (for example, an SSH disconnect during confirmation), the driver checks the recorded signature on chain: if confirmed, it promotes the step to `confirmed` and continues; if unconfirmed or lacking a signature, it stops with `AMBIGUOUS_PENDING_STEP` so the operator can inspect the proposal index on chain before clearing or starting a new journal.
- A `completed` journal cannot be reused; specify a new `--journal` filename for a new pass.

## Failure Codes and Meanings

| Code / Error | Meaning | Operator Action |
|---|---|---|
| `LIVE_CONFIRM_REQUIRED` | `--mode live` invoked without `--i-understand-real-funds` | Add `--i-understand-real-funds` after checking caps and balances |
| `LIVE_CAPS_REQUIRED` | Missing `--max-position-usd`, `--max-lamports`, or `--max-usdc` | Supply all three explicit cap flags |
| `CAP_EXCEEDS_CEILING` | Requested cap exceeds hardcoded upper ceiling | Lower the cap to or below the ceiling table above |
| `PREFLIGHT_INSUFFICIENT_*` | Vault or member SOL/USDC below minimum needed | Fund the rehearsal vault or member key and retry |
| `PREFLIGHT_PROPOSAL_IN_FLIGHT` | Another non-stale proposal is active or approved on the rehearsal squadron | Resolve (execute/reject/cancel) the existing proposal before running |
| `PREFLIGHT_OPEN_POSITION` | An open perp position already exists before a fresh run | Close the existing position or resume the journal that opened it |
| `TXCHECK_*` / `UNEXPECTED_*` / `POSITION_CAP_EXCEEDED` | Guarded wallet refused a wire transaction that did not match the planned rehearsal action or caps | Inspect `<log without .log>.out/report-*.json` for the exact refusal; nothing was signed |
| `AMBIGUOUS_PENDING_STEP` | Previous run exited while a signature was in flight | Inspect the proposal index on chain; confirm whether it landed before resuming |
| `JOURNAL_ALREADY_COMPLETED` | `--journal` points to a finished pass | Supply a new `--journal` name for a fresh pass |
| `DRY_RUN_REFUSE_SIGN` | Expected refusal in `--mode dry` after local decode verification passed | Normal outcome for `--mode dry` |

## Create Squadron Modes (`create/`)

- **`--mode create-dry`** (no secret keys, zero signatures): walks S03 -> S04 -> 2-member / threshold 2 / 60 s lock / Vault 0 -> SignSheet -> `solana:signTransaction`, decodes the wire transaction with `@opensquadron/txcheck`, `@opensquadron/decode`, and `@opensquadron/squads`, checks two-endpoint `ProgramConfig`, rent, blockhash, and screen figures, refuses to sign, and checks "not signed" + retry.
- **`--mode create-live`** (real funds, operator-only, one create per journal): requires `--i-understand-real-funds`, `--max-lamports` (default `10000000`, hard ceiling `20000000`), `--create-member <pubkey>`, `--journal <file>`, and `OSQ_MEMBER1_KEY_FILE`. After landing, verifies the new `Multisig` account on two endpoints and checks S03 list + S05 overview.

```bash
set -a
. /home/claude/.secrets/opensquadron/access-service-token.env
set +a
OSQ_MEMBER1_KEY_FILE=/home/ops/.secrets/opensquadron/rehearsal-voter-1.json \
ops/run-box/web-int.sh /home/claude/code/opensquadron-wt/CREATE-LIVE create-live \
  --mode create-live \
  --i-understand-real-funds \
  --create-member EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH \
  --max-lamports 10000000 \
  --journal create-live-1.json
```
