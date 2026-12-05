# Contracts core (contracts-v1)

The core contracts of OpenSquadron: the TypeScript types of PLAN section 4.2 with a zod schema for every data shape, JSON Schema generated from those schemas, the OpenAPI document for the core routes of section 4.3, the detail-panel registry, the wording key list, the data-hook names, the compile argument schemas and the core fixtures.

## Layout

| Path | Content |
|---|---|
| `src/core/base.ts` | `Address`, `Sig`, `Exact`, `U64`, `UnixMs`, `Source`, `VenueId`, `Reading`, `Ix`, `VerifiedRead`; `VerifiedDataHash` and its helpers (v1.3) |
| `src/core/decode.ts` | `AssetRef`, `DecodedAction`, `RiskCode`, `RiskFlag`, `ACTION_KINDS`; `PerpTradeAction`, `DecodedActionV13`, `ACTION_KINDS_V13` (v1.3) |
| `src/core/squads.ts` | `Member`, `SpendingLimitView`, `SquadronSnapshot`, `ProposalView`, `SimulationCheck`, `ConfigAction`, `PreparedTx` |
| `src/core/rpc.ts` | `Rpc` and the data it returns; `RpcHelpers` and `RpcClient` (v1.1) |
| `src/core/venues.ts` | `PerpsVenue` and every venue shape, `Settlement`, `InnerPlan`, `OuterPrelude` |
| `src/core/builders.ts` | `SquadsBuilders`, the builder argument types and `CompileRequest` |
| `src/core/market.ts` | `MarketData`, `PoolLiquidity`, `CallLogEntry`, `Finding`, `PushType`, `PushPayload`, `NotificationSink` |
| `src/core/panels.ts` | `DetailPanelId`, `DETAIL_PANEL_ORDER`, `DetailPanelInput`, `orderPanels` |
| `src/core/wording.ts` | `WORDING_KEYS` and `WordingTableSchema` for `packages/decode/src/words/wording.json` |
| `src/core/hooks.ts` | `DataHooks` and `DATA_HOOKS`: the data-hook names with parameters and result types |
| `src/core/api.ts` | HTTP bodies not declared in section 4.2: health, JSON-RPC, overview, risk, session, devices, errors |
| `src/core/txcheck.ts` | `TX_REFUSAL_CODES`, `TxRefusal`, `SignAction`, `SignIntent`, `VerifyOptions`, `TxCheckResult` and the verifier signatures (v1.1, changed in v1.2) |
| `src/core/briefing.ts` | `Briefing` and its blocks, `BriefingLink` (v1.3, screen S25) |
| `src/core/clients.ts` | `PairedClient`, `PairedClientList`, `PairedClientScope` (v1.3, screen S27) |
| `src/core/registry.ts` | `CORE_SCHEMAS`: every named schema; the single source for JSON Schema and OpenAPI names |
| `schema/core/<Name>.json` | One JSON Schema (draft 2020-12) per name, referencing siblings by file name |
| `schema/core/core.schema.json` | The same schemas bundled under `$defs` |
| `openapi.yaml` | OpenAPI 3.1 for the core routes; components are the same JSON Schemas |
| `fixtures/core/index.json` | Manifest: fixture file to schema name (`[]` marks a list) |
| `fixtures/core/v1-3/` | Fixtures of the v1.3 shapes, with their own `index.json` |

Each schema in `schemas.typecheck.ts` is proved at compile time to parse to exactly its declared type.

## Commands

```
npm -w @opensquadron/contracts test               # fixtures, generation check, registry tests
npm -w @opensquadron/contracts run typecheck      # includes the schema-to-type identity checks
node packages/contracts/src/core/generate.ts      # rewrite schema/core and openapi.yaml
node packages/contracts/src/core/generate.ts --check
```

`schema/core/**` and `openapi.yaml` are generated; edit the zod schemas and run the generator. The test suite fails when a generated file is out of date.

## Rules the schemas enforce

- `Exact` is a signed decimal string without exponent, plus sign or leading zeros (`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`).
- `U64` is an unsigned decimal integer string within the u64 range.
- `Address` is base58 of 32 to 44 characters; `Sig` base58 of 64 to 88.
- `UnixMs`, slots and counts are non-negative safe integers.
- Objects are closed in JSON Schema (`additionalProperties: false`). zod parsing strips unknown keys, so an older reader keeps working after an additive change; the fixture tests compare the parse result with the input to catch undeclared keys.
- `WordingTableSchema` is strict: a missing or an extra key fails.

## Choices where section 4.2 or 4.3 leaves room

1. **`DetailPanelInput.run`.** Section 4.2 types it as `AgentRunRecord`, which belongs to the agentic contracts (F-11, `contracts-agentic-v1`). Core must not wait for that tag, so `DetailPanelInput<Run = unknown>` takes the run type as a parameter and its schema accepts any `run`. The agentic contracts export `DetailPanelInput<AgentRunRecord>` for the `why` panel and validate `run` there.
2. **`VenueId`** is declared in `base.ts` rather than with the venues, because decoded actions and venues both use it. It is exported under the same name.
3. **`Reading<T>` in JSON Schema** is generic in TypeScript only. JSON Schema and generated models get the two concrete forms in use: `ReadingExact` (prices, carry) and `ReadingString` (finding sources).
4. **`VerifiedRead.accounts[].dataHash`** is a lowercase hex SHA-256, so web, Android and iOS produce comparable hashes. Since v1.3 the contract states what `packages/solana` hashes: the existence tag, then the data (see v1.3 item 1).
5. **`ConfigAction`** mirrors the seven Squads v4 config actions with field names from the program (`newMember`, `oldMember`, `newThreshold`, `newTimeLock`, `spendingLimit`, `newRentCollector`, and the `AddSpendingLimit` fields). The discriminator is `op`, with the same seven names as `DecodedAction` of kind `config`. A new member's permissions are the three booleans of `Member` instead of the bit mask; the SOL mint is `'SOL'` as in `SpendingLimitView`.
6. **Compile route.** `POST /v1/compile` takes `{ kind, args }` where `kind` is a `SquadsBuilders` method name (`createSquadron`, `createProposal`, `createConfigProposal`, `vote`, `execute`, `close`) and `args` is that method's argument. It answers `PreparedTx[]`.
7. **`Rpc`** declares `getAccount`, `getAccounts`, `readVerified`, `getProgramAccounts`, `getLatestBlockhash`, `simulate`, `send` and `getSignatureStatuses`. Lamports are `U64` strings; RPC errors are carried as compact JSON strings so every app can store and compare them.
8. **Read models for phones** (overview, risk) are not spelled out in section 4.2. `SquadronOverview` and `RiskReport` carry the figures S05 and S21 name; exposure is per underlying asset with signed perp USD. Both routes take an optional `monthlySpendUsd` query for runway.
9. **Session.** `POST /v1/session` takes the address, the exact signed Sign In With Solana message text and the base58 signature, and returns a bearer token with its expiry. Freshness and domain are read from the message itself; there is no separate nonce route in section 4.3.
10. **Devices.** A registration names the squadron, the channel (`telegram`, `fcm`, `apns`, `webhook`), the target (push token, chat id or webhook URL) and the push types it wants.
11. **Wording keys** are the fourteen action kinds plus one key per push type, written `push.<PushType>`, because section 4.5 takes push titles from the same table.
12. **Data hooks.** Names are `use<Thing>`; Android uses the same names without the prefix as repository methods. `DATA_HOOKS` records each result as a schema name (`[]` list, `{}` map keyed by mint, `?` nullable) and the cut that first needs it.
13. **Policy, agent and MCP routes** of section 4.3 are not in `openapi.yaml`; they belong to `openapi-agentic.yaml` with the agentic contracts.
14. **Squadron shape of the fixture.** "2-of-3 with an Initiate-only agent" reads as three voting members with threshold 2, plus a fourth member, the agent, holding Initiate only. The agent cannot vote, so it does not count toward the three.

## v1.1 additions

Additive only: no existing name, field or fixture changed shape, and every v1 fixture parses as before. New fields are optional, so a v1 reader keeps working.

1. **Transaction check** (`txcheck.ts`, requested by SQ-08). `TX_REFUSAL_CODES` and `TxRefusalCode`: the 34 codes of `packages/txcheck`, in its order, so the web, Android and iOS verifiers share them. `TxRefusal` (`code`, `message`, `instruction?`, `detail?`), `VerifyOptions`, `TxCheckResult<Checked>`, `CheckedTxSummary` (the fields every verifier reports), `TxRefusedErrorLike`, and the signatures `VerifyPrepared`, `AssertPrepared`, `CheckProposalOnly`, `AssertProposalOnly`, gathered in `TxVerifier`. `AGENT_TX_PURPOSES` lists the purposes an agent key may sign. Schemas: `TxRefusalCode`, `TxRefusal`. The sentence for each code stays in `packages/txcheck` as `TX_REFUSAL_MESSAGES`.
2. **Unknown minimum** (requested by VEN-01). `PerpMarket.minCollateral?: PerpMinimum`, where `PerpMinimum` is `{ state: "known"; usd }` or `{ state: "unknown" }`. With `"unknown"`, `minCollateralUsd` is not a minimum and must not be shown as one. Without the field, readers treat `minCollateralUsd` as in v1.
3. **Side and collateral terms** (requested by VEN-01). `PerpMarket.sides?: PerpMarketSide[]`: per side and collateral asset, the opening fee, the signed carry reading, the maximum size, `maxSizeBasis` (`remaining` counts current aggregate headroom; `configured` uses the configured cap because headroom is not available), an optional `minCollateral` and `active`. The top-level figures keep their v1 meaning.
4. **RPC helpers** (requested by SOL-01). `RpcHelpers`: `getSolBalance`, `getTokenBalances`, `getLookupTable`, `simulateWithDiffs`, `getPriorityFee`, `confirm`, `sendAndConfirm`; `RpcClient` is `Rpc` plus `RpcHelpers`. Data shapes `ReadingU64`, `TokenBalance`, `LookupTable`, `BalanceDiff` (the `SimulationCheck.diffs` item), `SimulationWithDiffs`; `ConfirmOptions`; `AssociatedTokenAddress`; `TOKEN_PROGRAM_ID`, `TOKEN_2022_PROGRAM_ID`, `TOKEN_PROGRAM_IDS`.
5. **Root exports** (requested by the web shell). `src/index.ts` names `DETAIL_PANEL_ORDER`, `DETAIL_PANEL_FOLDERS`, `orderPanels`, `DetailPanelIdSchema`, `DetailPanelInputSchema` and the types `DetailPanelId`, `DetailPanelInput` explicitly; `v1-1.test.ts` imports them by package name.
6. **`U64Schema`** fails on a malformed string instead of throwing from `BigInt` (for example `"1.5"`). Its JSON Schema is unchanged.

Generated files: nine new files in `schema/core/`, additions to `PerpMarket.json`, `core.schema.json` and the `openapi.yaml` components.

## v1.2 changes

Breaking, in `txcheck.ts` only (requested by FIX-TXCHECK after the review `review-txcheck-gemini.md`). A verifier must be told what the person was shown, so a transaction cannot verify as a different action than the one chosen. No other file and no fixture changed; `npm run generate` writes the same files as in v1.1.

1. **Signatures.** Each of the four takes a required `intent: SignIntent` as its third argument; `options` moves to fourth:
   - `VerifyPrepared`: `(prepared, connectedKey, intent, options?) => TxCheckResult`
   - `AssertPrepared`: `(prepared, connectedKey, intent, options?) => Checked`
   - `CheckProposalOnly`: `(prepared, agentKey, intent, options?) => TxCheckResult`
   - `AssertProposalOnly`: `(prepared, agentKey, intent, options?) => Checked`
   The v1.1 call shape `(prepared, key, options)` no longer compiles, and at run time it is refused with `declarationMismatch` (the options object is not an intent).
2. **New names.** `SIGN_ACTIONS` (13 actions: `squadron.create`, `vault.create`, `vault.createAndApprove`, `config.create`, `config.createAndApprove`, `buffer.write`, `approve`, `reject`, `cancel`, `approveAndExecute`, `execute`, `close`, `buffer.close`) and `SignAction`; `SIGN_ACTION_PURPOSES` (the `PreparedTxPurpose` of each action); `AGENT_SIGN_ACTIONS` (`vault.create`, `buffer.write`); `SignIntent` `{ action, multisig, vaultIndex: number | null, transactionIndex: U64 | null, payloadHash }`, where `payloadHash` is the lowercase hex SHA-256 of the payload rendered (the compact vault message, the Borsh `Vec<ConfigAction>`, or the `multisig_create_v2` arguments without the memo; see the comment on `SignIntent`). Every intent field comes from the device's route, its own read or the payload it rendered, never from the `PreparedTx`.
3. **`VerifyOptions`.** `expect` is removed (its facts are now in the intent). Added, all evidence the device read or built itself: `vaultMessage` (the complete compact message; required by `buffer.write`), `transactionAccount` (the VaultTransaction or ConfigTransaction account; required by votes, executes and `close`), `transactionBuffer` (the TransactionBuffer account; required by a create from a buffer and `buffer.close`), `lookupTables` (table contents by address; required by the agent guard when a vault message loads from tables). `maxPriorityFeeLamports` is unchanged.
4. **Schemas.** `SignActionSchema` and `SignIntentSchema` are exported but not registered in `CORE_SCHEMAS`, so no JSON Schema is generated for them yet.
5. **Refusal codes: none added, removed or renamed.** `TX_REFUSAL_CODES` keeps its 34 codes in order (`v1-1.test.ts` pins the count). The new refusals reuse existing codes, whose sentences in `packages/txcheck` were widened to cover them:
   - `declarationMismatch`: an intent that is malformed or does not match the purpose, the payload hash, the transaction account or the buffer's final hash; a missing transaction account; declared prelude programs that differ from those present.
   - `squadsInstructionNotAllowed`: an instruction outside the intent's action; a draft proposal. `squadsInstructionOrder`: the action's instructions missing or out of order (for example a `proposal_create` without the create it proposes).
   - `wrongPda`: a vault index other than the one shown; a buffer of another creator or index.
   - `wrongAccount`: an account the program writes that is not writable; an account no instruction uses.
   - `innerMessageMalformed`: a buffer step or create from a buffer without its evidence; an incomplete buffer; a vault message with a repeated key, table or table entry, an empty table, or trailing bytes.
   - `lookupTableNotAllowed`: an agent vault message that loads from a table the device did not read.
   - `preludeNotAllowed`: a prelude anywhere but before a vault execute. `instructionNotAllowed`: a prelude program off the verifier's fixed list.
   - `malformed`: an outer lookup table entry loaded twice. `computeBudgetMismatch`: an invalid declared or encoded compute budget value. `priorityFeeTooHigh` now counts the default limit as Solana does (compute budget instructions included).

Broken by the signature change: `src/core/v1-1.test.ts` (the 2-argument `VerifyPrepared` assignment and call), which this task may not edit; its run-time assertions still pass. No app caller in web, squads or server called the verifier.

## v1.3 additions

Additive only: no existing name, field or fixture changed shape, every v1, v1.1 and v1.2 fixture and test passes unchanged, and every new field is optional. Generated files were regenerated: 14 new files in `schema/core/`; additions to `PerpPosition.json`, `WordingTable.json`, `core.schema.json`, `openapi.yaml` and, through the core schemas they embed, `schema/agentic/agentic.schema.json`, `schema/agentic/mcp-tools.json` and `openapi-agentic.yaml`; the `dataHash` description in `VerifiedRead.json`.

1. **Verified-read hash** (requested by FIX-RPC, CR-RPC-1, LOW-4). `VerifiedRead.accounts[].dataHash` is the lowercase hex SHA-256 of a one-byte existence tag followed by the account data: SHA-256(`0x01` || data) for an account that exists and SHA-256(`0x00`) for one that does not, as `packages/solana` `readVerified` records it from the first endpoint's bytes. New names: the type `VerifiedDataHash` (the field's type, still a string), `VERIFIED_READ_TAG_ABSENT` (0), `VERIFIED_READ_TAG_PRESENT` (1), `VERIFIED_DATA_HASH_DESCRIPTION`, `VerifiedDataHashSchema` (not registered; the field stays inline in `VerifiedRead.json`), `verifiedReadPreimage(data | null)` (the hashed bytes) and `verifiedDataHash(data | null)` (the hash, through Web Crypto, in browsers and Node). Only the field's description changed in the JSON Schema.
2. **Sign schemas registered** (requested by FIX-TXCHECK, batch 4b item 3). `SignAction` and `SignIntent` are in `CORE_SCHEMAS`, with generated `SignAction.json` and `SignIntent.json` and OpenAPI components. The v1.2 schemas are unchanged.
3. **Briefing and paired clients** (requested by D-04 for screens S25 and S27). `Briefing`: `id`, `multisig`, `at`, `previousAt` (`null` on the first), optional `runId`, and the five blocks in screen order (`BRIEFING_BLOCKS`): `nav` (`BriefingNav`: `navUsd`, signed `changeUsd` or `null`, optional `runwayMonths`, `priceSources`), `changes` (`BriefingChange`: price, balance, position or proposal rows), `breaches` (`BriefingBreach`: rule, current, limit, onChain), `pending` (`BriefingPending`: active or approved proposals) and `agent` (`BriefingAgentRow`: an agent run status or `checked` with a verdict); then `summary` (`BriefingSummary`, written by `template` or `model`) or `null`. Every row carries a `BriefingLink` (asset, vault, proposal, position, policy rule or agent run), so no figure stands without its source. `PairedClient`: `clientId`, `name`, `mode` (`oauth` or `local`), the member `key`, `scopes` (`PairedClientScope`, the `McpScope` names), `pairedAt` and `lastCallAt` or `null`; `PairedClientList` is `PairedClient[]`. Core does not import the agentic contracts; `v1-3.test.ts` proves the scope and run-status names match theirs. No route or data hook is declared for them in v1.3.
4. **Trade action** (requested by VEN-04, CHANGE-REQUEST item 2). `PerpTradeAction`, kind `perp.trade`: `venue`, `market`, the taker `account`, `direction` (`buy` or `sell`), `maxSizeBase`, the frozen `limitPrice`, `mode` (`netted`), `counterparty` and `settle`. It describes a trade whose effect depends on account state at execution, such as a Percolator NETTED trade (op 23, mode 4), without calling it an open or a close. It is not a member of `DecodedAction`: adding a kind there changes the shape that decode's wording renderer and the phone action models handle exhaustively. `DecodedActionV13` (`DecodedAction | PerpTradeAction`, JSON Schema `anyOf` of the two), `ACTION_KINDS_V13`, `TRADE_DIRECTIONS` and `TRADE_MODES` carry it; `ACTION_KINDS` keeps its fourteen kinds. Wording: the key list lives in contracts, so `perp.trade` is a key: `ACTION_WORDING_KEYS_V13` and `WORDING_KEYS_V13` list it, and `WordingTableSchema` accepts it as an optional entry (still strict for any other extra key). It becomes required when `DecodedAction` gains the kind.
5. **Position equity, fees and collateral mint** (requested by SRV-03). Optional on `PerpPosition`: `collateralMint` (`Address`), `accruedFeesUsd` (charges accrued and not yet paid), `closeFeeUsd` (fee to close the whole position at `markPrice` now) and `equityUsd` (`collateralUsd + unrealizedPnlUsd - accruedFeesUsd`, signed; the close fee is not subtracted). A NAV after fees reads `equityUsd`.

Not in v1.3, still open for the contracts owner: both endpoint slots and the commitment on `VerifiedRead` (rest of CR-RPC-1), `PreparedTx.innerMessageHash` and `VoteArgs.expectedTransactionHash` (FIX-SQUADS CR-1, CR-2), the prelude allow-list (CR-3), the block-height declaration of CR-RPC-3, and MKT-02's market-reading metadata.

## v1.4 additions

Additive only: no existing name, field, schema or fixture changed shape, every v1 to v1.3 fixture and test passes unchanged, and `schema/core/*.json` / `openapi.yaml` are unchanged so generated native models stay in sync until the Kotlin/Swift codegen pass registers the new schemas.

1. **Non-terminal settlement observation** (`venues.ts`, FIX-SETTLE defect 1). `SettlementNotObserved` (`{ state: "notObserved"; request: Address; retryable: true; reason?: string }`), `SettlementV14` (`Settlement | SettlementNotObserved`), `SETTLEMENT_STATES_V14`, `SettlementNotObservedSchema` and `SettlementV14Schema`. Kept outside v1 `Settlement` (as `PerpTradeAction` / `DecodedActionV13` in v1.3) because `packages/ui-web`, `SignSheet` and the generated native models handle the five v1 states exhaustively. `PerpsVenue.settlement` returns `Promise<SettlementV14>`; live data providers re-check and map non-terminal/retryable results to the existing `pending` presentation.
2. **Settlement baseline and options** (`venues.ts`, FIX-SETTLE defect 2). `SettlementBaseline`, `SettlementOptions`, `SettlementBaselineSchema`, `SettlementOptionsSchema`; `PerpsVenue.settlement(c, t, executeSig, options?)` accepts an optional fourth parameter and `PerpsVenue.captureSettlementBaseline?(c, t)` is declared additively.
3. **Two-endpoint verified transaction history** (`rpc.ts`, FIX-SETTLE defect 3). `SignatureHistoryEntry`, `SignatureHistoryOptions`, `RpcCompiledInstruction`, `RpcTransaction`, `TransactionReadOptions`, `VerifiedSignatureHistory`, `VerifiedTransactionRead` and their zod schemas; optional `getSignaturesForAddressVerified?` and `getTransactionVerified?` on both `Rpc` and `RpcHelpers`, with `RpcClient` kept as v1's `extends Rpc, RpcHelpers`. Both endpoints must agree; mismatch returns empty/null payload with `read.match: false`. The two methods are optional members of `RpcHelpers` rather than a separate interface because that keeps every v1.3 `RpcClient` implementer (such as `apps/server`'s `SolanaRpc`) assignable with no new required member and no change to the `RpcClient` line, while callers that find a method absent fail closed instead of reading one endpoint.
4. **Priority fee bounds and expired-transaction error** (`rpc.ts`, `builders.ts`, FIX-SETTLE defect 4). `PriorityFeeBounds`, `PriorityFeeOptions`, `TransactionExpiredDetails`, `TransactionExpiredError`, `isTransactionExpiredError`, `ConfirmationClassification` (with schemas) in `rpc.ts`; `RpcHelpers.getPriorityFee(writableAccounts?, percentile?, options?)` takes optional `PriorityFeeOptions`; `WriteBuilderOptions` in `builders.ts`.

## v1.5 additions

Additive only: no existing name, required field or fixture changed shape, every v1 to v1.4 fixture and test parses unchanged, and both new fields are optional. Generated files were regenerated: `schema/core/DecodedAction.json`, `schema/core/core.schema.json`, `openapi.yaml`, and the agentic schema outputs that embed `DecodedAction`, plus the Android (`apps/android/chaincore/model/**`) and iOS (`apps/ios/ChainCore/Sources/Model/**`) generated contract models.

1. **Bilateral counterparty leg** (requested by DEC-MIRROR / AND-04). Optional `counterparty?: { account: Address; side: "long" | "short" }` on `DecodedAction` kinds `perp.open` and `perp.close`. Names the opposite portfolio account and side on a two-sided Percolator trade alongside the vault's own `account` and `side`.
2. **Account close rent recipient** (requested by DEC-MIRROR / AND-05). Optional `rentRecipient?: Address` on `DecodedAction` kind `perp.account`. Records where reclaimed rent is sent when `op` is `"close"`. Until every client renders `rentRecipient`, decoders accept closes only when rent returns to the vault and fail closed to `unknown` for third-party recipients.

## Fixtures

`fixtures/core/` holds one squadron snapshot, eight proposals covering every `ProposalStatus` and every `DecodedAction` kind, three perp positions (a filled Jupiter short, a Jupiter short awaiting its keeper, a Percolator short) and six findings across the three verdicts. Addresses other than well-known program and mint ids are SHA-256 hashes of a label, so no key is known for them. Fixture strings never reach a release build.

`fixtures/core/v1-3/` holds the v1.3 shapes: one briefing, two paired clients, two `perp.trade` actions and a collateral deposit as `DecodedActionV13`, two positions with equity, fees and collateral mint (equity checked against its formula in `v1-3.test.ts`), and two sign intents. `fixtures/core/v1-4/` holds the v1.4 shapes (`SettlementV14`, `SettlementBaseline`, `VerifiedSignatureHistory`, `VerifiedTransactionRead`, `PriorityFeeBounds` and `ConfirmationClassification`), verified in `v1-4.test.ts`. The top-level manifest and its four files are unchanged.
