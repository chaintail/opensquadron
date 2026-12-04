# Percolator decode vectors

`packages/vectors/out/decode-percolator/ix.json` contains 28 offline cases in
`vectors-decode-v1` format for operations 5, 6, 7, 10, 11, 19 and 23. The
instruction oracle is an Apache-2.0 extraction of percolator-cli at
`dc6bdde6e36c1ac68134527104a52446e7625eac`. The retained builder bodies are
unchanged. `vendor/NOTICE`, `vendor/LICENSE` and `vendor/upstream.json` retain
the licence and record full source hashes, excerpt locations and local hashes.
Generation verifies those local hashes before producing the corpus.

Every case has a stable `name`, `parameters` (CLI builder name, opcode and raw
arguments), `input` (the contracts `Ix`) and `expected` (one contracts
`DecodedAction`). File-level `context` supplies USDC metadata, BTC/ETH market
names and the bilateral display convention. `manifest.json` pins the oracle,
output SHA-256, byte length, case count and seven-op coverage. Addresses target
the recorded Round 4 deployment; they do not assert that it is currently live.
The owner is a deterministic off-curve public address, and the portfolio and
counterparty addresses are label hashes. No private key is created.

| Operation | Coverage | Expected action |
| --- | --- | --- |
| 5 InitPortfolio | Vault owner | `perp.account` create |
| 6 DepositCollateral | USDC, third-party depositor, exact integer boundaries | `perp.collateral` deposit |
| 7 WithdrawCollateral | USDC, exact integer boundaries | `perp.collateral` withdraw |
| 10 RefreshLeg | Permissionless, owner-authorized haircut, bankruptcy probe | Lossless `unknown` |
| 11 Trade | Bilateral OPEN/CLOSE, precision boundaries, omitted price | `perp.open`/`perp.close`, or `unknown` for at-mark |
| 19 CloseAccount | Rent to owner and to a different recipient | `perp.account` close |
| 23 TradeWithMatcher | OPEN/CLOSE on both sides, BTC/ETH, precision, trailing accounts, NETTED, basket, omitted limit | `perp.open`/`perp.close`, or lossless `unknown` |

Amounts, quantities and prices are decimal integer strings at the builder
boundary and use `bigint` during serialization. Display expectations are
authored from those stated parameters in `corpus.ts`, including values above
2^53 and u64 max; no production decoder computes them. E6 base size and price
are represented as exact decimal strings. No USD notional, collateral proceeds,
fill result, market price or current position state is inferred. For matcher
instructions, `sizeBase` represents the requested maximum quantity; the matcher
can fill less. Vector acceptance is a decoding check, not execution evidence.

The bilateral view is the long portfolio (key 2); both owners are required
signers. A consumer displaying the short portfolio instead must explicitly
choose that perspective and assert the corresponding action. For matcher
CLOSE, `takerIsLong` names the position being reduced: true is a long close,
even though the economic execution is a sell. OPEN uses the same position-side
meaning. Market accounts and extra accounts retain their original order.

The frozen action contract cannot express RefreshLeg, a NETTED trade that may
open/close/flip based on state, or a multi-leg basket as one action. Those cases
expect `unknown` and retain every account meta and byte. An omitted bilateral
execution price means at-mark; an omitted matcher limit means unbounded. They
also remain `unknown`, because a literal display price would invent a bound.
Unknown envelopes are constructed directly from the built instruction without
calling any decoder. Extending these semantics requires a contract change.

Run from the repository root. Each wrapper writes a log and hashed JSON receipt
under `proof/` and prints one summary line:

```sh
node packages/vectors/src/decode-percolator/verify.mjs generate
node packages/vectors/src/decode-percolator/verify.mjs regeneration
node packages/vectors/src/decode-percolator/verify.mjs focused
node packages/vectors/src/decode-percolator/verify.mjs acceptance
node packages/vectors/src/decode-percolator/verify.mjs typecheck
```

`acceptance` runs `npm -w @opensquadron/vectors test`; `typecheck` runs root
`npm run typecheck`. The explicit generator also supports `--check`, which
compares hashes without writing. Tests independently serialize the wire layout,
check every ordered account/signing/writability meta, replay CLI arguments,
validate contract schemas, verify exact decimal expectations and enforce
coverage. Existing vector generators and outputs are untouched.

`verify.mjs consumer` separately measures the existing public
`@opensquadron/venue-percolator.decode`. Its audit expects the six named gaps
in `CHANGE-REQUEST.md`; the audit passing does not mean those cases decode
correctly. Corpus generation and acceptance never import that consumer.
`proof/consumer-compatibility.json` records 22/28 matching actions and all six
actual/expected pairs. `proof/verification.json` pins the final evidence and
source hashes. No RPC, metered API, VM, port, signed transaction or funds are
needed. Live execution is outside this task.
