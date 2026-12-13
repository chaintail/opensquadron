# Phone treasury projections

The core folder loader mounts four public GET routes at `/v1/squadrons/:multisig/`:
`overview`, `positions`, `risk`, and `health`. Core applies its public rate limit.
Successful bodies are parsed with the frozen contracts schemas before being sent.
Invalid addresses or spending inputs return 400, an absent multisig returns 404,
and an incomplete upstream read returns a bounded 503 `ApiError`.

`createRouter(core)` composes the shared Squads reader, Jupiter position reader,
keyless market reader and exact risk helpers. `createReadRouter(source, now)`
accepts an injected read source for offline HTTP verification. These responses
are projections for display; devices still obtain and compare their own signing
accounts from two independent RPC endpoints.

`READ_RPC_SECONDARY` supplies the second endpoint used by verified proposal reads.
The default pairs the configured RPC with a different public Solana provider.
`READ_VAULT_INDEXES` is a comma-separated list of additional indexes from 0 through
255. The snapshot always includes vault 0 and every spending-limit vault.
Vault PDA seeds cannot be enumerated from the multisig account alone; operators
must supply other vault indexes. No chain write, signer or user key is involved.

NAV sums native SOL and initialized Token/Token-2022 holdings at current positive
prices, plus open Jupiter positions' collateral and unrealized PnL. It does not
add position notional to NAV. Unpriced nonzero holdings and stale prices stop the
valuation. Unknown mints retain their mint address as the exposure identity.
Known keyless assets map by verified mint. USDC vault balances form liquid
reserves; venue collateral does not. Optional `monthlySpendUsd` on overview and risk
is an exact nonnegative decimal; a positive spend produces reserve runway. Day
change and historical spending are absent because no historical inputs were read.

Risk exposes signed net exposure, gross exposure before netting, absolute net
concentration as a share of NAV, gross exposure divided by NAV, and position
collateral divided by NAV. Its two instantaneous stress rows move non-stable
underlyings by minus/plus 20 percent, holding stablecoins constant. Decimal division
uses eight places with half-even rounding. These are linear scenarios; future
fees, liquidation paths and keeper fills are not simulated.

Pending count and health share one complete paired read per snapshot with the hosted
read-only tools. SQ-01 checks every index including closed accounts and verifies
retained payloads against the current multisig. The inclusive limits are 10,000
indexes, 5,000 retained proposals and a 60-second deadline. Exceeding the limits
or losing a verified response leaves the count unavailable. Stale draft/active/config proposals do not
count, while already approved vault and batch proposals survive staleness. Health
runs the shared H1–H7 checks and attempts member nonce-account discovery. Signature
history is not scanned; H6 explicitly reports unread evidence as review.

Current scope and contract change request: position reads cover Jupiter, the venue
dependency of SRV-03. The frozen `PerpPosition` does not carry collateral mint,
accrued charges, or net account equity. NAV here is therefore before those charges;
directional exposure covers vault holdings and position notional, excluding venue
collateral delta. Add these fields through the contracts owner before consumers
claim NAV after fees or complete collateral exposure. Other venue account-equity
readers and staked-token beta mappings remain integration work.

Run jobs through `python3 apps/server/src/routes/read/verify.py NAME COMMAND...`.
It writes one summary and a receipt under `evidence/`; logs remain in `/tmp`.
Offline verification is `npm -w @opensquadron/server test` and root
`npm run typecheck`. `node apps/server/src/routes/read/live-check.ts` is separate,
keyless, read-only acceptance against a public mainnet multisig. It exercises all
four routes over a Unix HTTP socket and records raw RPC replies for offline replay.
The live receipt proves schema conformance for its recorded treasury, not a funded
position, wallet approval, transaction execution, or device pass.
