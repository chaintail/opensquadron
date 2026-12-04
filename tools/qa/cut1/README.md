# Cut 1 adversarial verification

From the repository root, with Node 24 and `npm ci` completed:

```sh
node tools/qa/cut1/run.mjs
```

This is the QA-09a acceptance command. It runs offline, emits one summary line, and exits nonzero if the clean suite fails, a mutation survives, a restored control fails, an input changes on disk, or a receipt hash differs. It does not start a server, contact an RPC endpoint, or use a paid API. Transactions run only inside LiteSVM against the testkit's pinned Squads binary and mainnet feature/state snapshot. Keys exist only in process memory.

`evidence/acceptance.json` records the source base commit, Node version, hashes of exercised source and immutable inputs, hashes of the independent harness, each child command and its log hash, exact failing test names, mutation application hashes, membership readback, and cleanup checks. `evidence/acceptance.sha256` pins that receipt. Source hashes describe the tested working tree; the base commit alone does not include the new QA files. Logs are retained for inspection without being printed by the runner. Only the exercised source trees and declared fixture inputs are pinned; historical receipts are excluded.

`fraction.ts` is a fresh rational implementation using reduced `bigint` numerator/denominator pairs. It imports no application arithmetic, fixtures, vectors, or expected outputs. `fraction.test.ts` checks it against hand-derived identities, positive and negative midpoint ties, and repeating fractions. The oracle selects adjacent scaled integers by interval and midpoint comparisons. Production code uses decimal coefficients and scales. Comparisons require canonical decimal equality and an exact zero rational difference after the caller's specified rounding; no numerical tolerance is accepted.

The fixed corpus covers zero, negative zero, signed dust, mixed scales, values beyond the integer precision of a JavaScript number, u64 limits, 255 token decimals, all five rounding modes, and reporting precision of 0, 2, 8 and 18 places. Every Cut 1 monetary output exported by the exact, NAV and hedge areas is exercised:

| Output | Independent derivation |
| --- | --- |
| Decimal helpers and raw amounts | Rational arithmetic; raw integer divided by `10^decimals`; explicit scaled-integer rounding |
| Balance value and NAV | Raw units × price; sum vault assets and venue equity once |
| Spot, perp, net and gross exposure | Mint-keyed beta × valued balance; signed position legs; sum absolute individual legs before netting |
| NAV share | `100 × net / NAV` |
| Hedge and planned notional | `exposure × ratio / 100` |
| Required and planned collateral | Ceiling of `notional / leverage`, compared with the separately ceiled venue minimum; zero notional keeps zero collateral |
| Leverage and liquidation distance | `notional / equity`; signed adverse mark-to-liquidation move divided by mark |
| Signed carry | `notional × signed APR × days / 36500`; funding reverses for longs, borrow remains a cost |
| Stress NAV and percentages | Sum of `net sensitivity × move / 100`; add once to current NAV |

There are also refusal checks, provenance preservation checks, missing-price checks, stablecoin depeg scenarios, offsetting positions, and a first-order flat NAV check for a 100% hedge. No venue liquidation price, fill, funding observation or minimum is inferred from this synthetic corpus.

The runner executes a clean baseline, then each mutation in a fresh process, its immediate restored control, and the complete clean suite again. It accepts a red run only when exactly the expected named test fails and exactly one injection is recorded. Mutation anchors must occur once and the original module hash must equal its disk hash. The hook changes loaded source in memory; it never writes the target file. Both production and QA input hashes must remain unchanged afterward.

| Mutation | Named test and instrument |
| --- | --- |
| `agent-vote-bit`: membership mask `1` → `3`, flipping only Vote | `agent permission bit: Initiate-only cannot approve, reject, cancel or execute`. The SDK encodes membership into a local Squads account. Four separate proposals exercise all four operations. Cancel and execute use Approved proposals. The test requires the Squads `Unauthorized` log, rather than accepting an arbitrary failure. The mutation must read back mask 3 and allow the agent's approval; restoring reads back mask 1 and refuses all four operations. This is a mutation of the membership input, not a change to the on-chain program. |
| `hidden-authority`: omit the production SetAuthority danger flag | `hidden authority change: stored transfer bundle exposes every SetAuthority danger`. Independent SPL SDK encoders build compact stored vault messages containing transfers and a SetAuthority at the start, middle or end. Both token programs, four authority roles, replacement and revocation are covered. The test checks the decoded authority action and the complete danger flag evidence; a transfer-only control has no flag. |

The separate agent guard test accepts SDK-built vault/proposal creation and requires typed refusals for approve, reject, cancel, execute and config creation, including a vote appended to an otherwise allowed creation transaction.

Required companion checks, each retaining a hashed receipt:

```sh
scripts/guards/run-job tools/qa/cut1/evidence/qa-typecheck -- node node_modules/typescript/bin/tsc -p tools/qa/cut1/tsconfig.json
scripts/guards/run-job tools/qa/cut1/evidence/typecheck -- npm run typecheck
scripts/guards/run-job tools/qa/cut1/evidence/workspace-tests -- npm test --workspace=@opensquadron/risk --workspace=@opensquadron/txcheck --workspace=@opensquadron/decode
```

The tools directory is outside the root workspace test/typecheck scripts. Integration request: the CI owner should invoke the acceptance command and the local QA typecheck above in the Cut 1 gate. QA-09a owns no workflow or workspace manifest, so those files are untouched. Mainnet permission gates, keeper fills, device signing and release approval remain separate instruments; this suite makes no claim about them.
