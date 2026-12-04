# Proposal simulation

Import `simulateInnerAsVault`, `simulateExecute` and `EndpointMismatchError`
from `@opensquadron/decode`. Results use the frozen `SimulationCheck` contract.
This area never signs or sends a transaction, stores a key, or reads a server cache.

`simulateInnerAsVault(rpc, input)` takes a vault, a funded `feePayer` other than
the vault, a decoded Squads stored `message` (or its bytes), optional `encoding`
and verified `lookupTables`, the decoded `actions`, and the current venue
`prelude`. It recompiles instructions into an unsigned v0 envelope, with compute
budget and venue prelude before the inner instructions. Invoked programs move
to static keys; other accounts can remain in lookup tables. Vault and ephemeral
signers are represented as unsigned top-level signers. RPC simulation uses
`sigVerify: false` and `replaceRecentBlockhash: true`.

Render this scope as **Simulated as vault**. It cannot prove a CPI succeeds,
that a proposal has approvals, that its time lock has expired, or that a keeper
will fill a request. `buildSimulationEnvelope` is also exported for offline rigs;
its bytes are exclusively for simulation.

`simulateExecute(rpc, input)` takes the actual on-device `PreparedTx` as
`transaction`, its optional verified `lookupTables`, and the same action inputs.
It checks purpose, fee payer, execute discriminator, multisig and index-derived
proposal/transaction PDAs, then simulates those exact bytes, including the
execute-time prelude. An inner envelope cannot satisfy this check. The runtime
checks approvals and the time lock; a locked execute is `unconfirmed / locked`.
The caller must also use the signing verifier and perform the independent
account reads before hold-to-confirm. Simulation is no substitute for either.

Both high-level functions require `read: VerifiedRead` for the caller's stored
message, proposal and lookup-table inputs. Those inputs and token metadata must
be decoded locally from the corresponding matched account payloads, never from
a server projection. This module checks the match evidence, but cannot reconstruct
the original account hash from a decompiled message. It independently calls
`rpc.readVerified` for balance baselines. Any mismatch, including a mismatch
after simulation, throws `EndpointMismatchError`; do not offer an acknowledge
or continue action. A two-endpoint mismatch is never downgraded to a verdict.

Transfers automatically track their source and destination accounts. Amounts
convert to raw integer strings without rounding and repeated transfers aggregate
before comparison. SOL uses 9 decimals; SPL Token and Token-2022 account bytes
are checked for ownership, mint and initialization. Extra accounts can be
requested through `balances: { account, asset }[]`. Supply token account
addresses, rather than wallet owner addresses, for token balances.

For a Jupiter keeper open, funding token account and request escrow ATA bindings
are derived from the verified inner instruction. The execute path reads the
named VaultTransaction through `readVerified` to resolve these bindings. Optional
`keeperDeposits: [{ actionIndex, fundingAccount, escrowAccount }]` must agree with
the verified instruction. The expected effects are the collateral debit and escrow
credit. The result carries `reason: 'notFilledYet'`; `confirmed` here means
only that request collateral matches. It never means a filled position. A
successful request whose bindings cannot be resolved stays `unconfirmed`. Positions and keeper
settlement remain the venue adapter's responsibility.

The three verdicts are:

- `confirmed`: the supported decoded balance expectations match the observed
  post-state, or only memo/compute actions were supplied.
- `contradicted`: a measured source, destination or bound request escrow delta
  disagrees with its decoded amount.
- `unconfirmed`: RPC failure, missing or malformed state, an old simulation
  slot, a moving baseline, fee-payer SOL ambiguity, or an action whose effects
  this area cannot check. Unknown actions never acquire confirmation merely
  because the runtime returned success.

Diffs contain only requested balances, including newly created accounts with a
zero baseline. They are raw account balance projections, not a complete audit
of all account data changes. Failed simulations have no balance rows. Because
the frozen RPC interface cannot select one bank for before and after, a second
verified read rejects baselines that changed during simulation; public endpoint
bank behavior still needs G-SIM. Any result is only as recent as that simulation.

Runtime error codes are scoped to the originating program's failure line.
Squads 6021 is `locked`; Jupiter 6021 is `priceBandPassed`. The Percolator scout's
stale feed/leg, price clamp, margin and paused matcher codes map to the typed
reasons. Jupiter 6015 remains `programError` except for a single close action
whose verified 216-byte position account has the correct discriminator and a
zero size. That case is `notFilledYet`. Unrecognized programs and errors remain
`programError`. Phoenix mappings await measured venue errors; no codes are guessed.

Run acceptance and the required repository typecheck through the receipt wrapper:

```sh
node packages/decode/src/simulate/check.mjs acceptance
node packages/decode/src/simulate/check.mjs typecheck
node packages/decode/src/simulate/verify-receipts.mjs
```

`simulate.test.ts` runs the contradiction, loaded-program envelope, prelude,
time-lock boundary, real Jupiter escrow and unfilled close, exact amounts, and
failure cases offline. The local RPC adapter uses LiteSVM simulation post-account
bytes; it has no transport and no send implementation. Its two read labels are
local test instrumentation, not evidence about independent public endpoints.
The immutable mainnet binaries/state come from F-07. Public endpoint G-SIM,
keeper fills G-J1, and signing-path review QA-03a remain separate gates.

The global text gate currently fails in three unchanged MKT-01 files:
`packages/market/src/coingecko/README.md`, `index.ts`, and `smoke.ts`.
`proof/text-baseline.json` pins their working and original HEAD hashes; the
receipt verifier keeps these failures visible and rejects any additional text
failure. MKT-01 must resolve that copy outside DEC-03's ownership.
