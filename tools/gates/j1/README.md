# G-J1: Jupiter keeper execution from RJ

This gate creates one Squads 1-of-1 multisig, RJ, with no time lock. Its sole
member, create signer, fee payer and rent collector are the funded rig address.
Only the rig key at the path in the task brief is loaded. No key bytes are
written to state, evidence or output.

Run from the repository root on Node 24:

```
node tools/gates/j1/job.mjs offline-tests node --test tools/gates/j1/core.test.mjs
node tools/gates/j1/job.mjs preflight node tools/gates/j1/preflight.mjs
node tools/gates/j1/job.mjs live-preflight node tools/gates/j1/live.mjs preflight
node tools/gates/j1/job.mjs live-run node tools/gates/j1/live.mjs run
node tools/gates/j1/job.mjs acceptance node tools/gates/j1/verify.mjs --live
```

The first two commands are keyless. The third loads the authorized rig key to
check its public address, but sends nothing. The fourth sends mainnet
transactions. The final command checks pinned receipts and every recorded
transaction at both permitted public RPCs. Offline checks use the pinned
mainnet IDL and LiteSVM through the public testkit export; they never send to a
cluster.

The flow funds the vault with 11 USDC, then executes an intentionally
unfillable increase, a normal increase and an entire-position decrease.
Requests use 10 USDC collateral and USD 11 notional. Each keeper stage polls no
more frequently than every five seconds and stops after ten minutes. A normal
request refunded once gets one retry with a wider price band. A second refund
or a program refusal stops the run. The intentional price rejection has its
own result and does not consume the normal request's retry.

All monetary arithmetic uses exact integer atoms. USD notional and prices use
six decimal places; USDC uses six and SOL nine. Native RPC numeric amounts are
converted at the boundary. The documented USD 10 minimum is separately
identified from this gate's measured USD 10 request. This run does not search
for a smaller accepted boundary. The maximum-leverage field is in basis
points; the actual position leverage is its size divided by collateral.

Before each send, the gate adds a conservative upper bound for that send to
its ledger of transaction-attributed net rig outflows. The cap is 120,000,000
lamports and 12,000,000 USDC atoms, including rent and fees. Other tasks'
transactions cannot consume this task's ledger or be mistaken for refunds.
The compute limit is 300,000 and the compute price 10,000 micro-lamports: the
priority fee is at most 3,000 lamports per transaction. A successful simulation
of the exact signed transaction immediately precedes every submission.

Multisig, proposal and stored transaction accounts are read at finalized
commitment from both RPCs and compared byte for byte. The stored instructions
are compared with the gate's persisted intent before execution. Disagreement
is a Stop. Market data is a projection: both endpoints are independently
validated, and the open uses the lower price while the close uses the higher
price to form their bands. Both observations are recorded. Pool, custody and
oracle accounts change between slots; their unrelated mutable fields are not
signing inputs. The preflight receipt records the original stopped read and
the control run that diagnosed it; no transaction was sent by that preflight.

`state.json` is atomically replaced before a send and after each finalized
step. `confirmed.jsonl` records confirmed step signatures. A single-process
lock protects the gate. A rerun confirms a previously persisted signature
before continuing and never repeats a confirmed transfer or creates another
multisig. If confirmation remains unresolved, the gate stops with that
signature persisted; do not discard state or start another RJ. Cleanup can be
resumed with `live.mjs cleanup` after all requests are terminal and the
position is closed. No automatic cleanup can withdraw collateral from an
open position.

The vault receives only the live rent for a Position, PositionRequest and
request ATA, plus the rent floor of its system account. Account sizes come
from the local execution and rent comes from both mainnet endpoints. Cleanup
sweeps all vault USDC and SOL above the rent floor through a vault transaction,
then reclaims each executed Squads transaction and proposal to the rig. The
multisig, empty vault ATA, zero-size Position and vault rent floor remain;
the proof records their balances.

Keeper evidence decodes actual Jupiter instruction bytes referencing the
exact request. Missing accounts, clean exits and program logs alone are not
fill proof. Refund evidence names the transaction signer that closed the
request. It does not establish that an arbitrary third party can close one.

`proof/gates/j1.json` is the durable gate result. It contains every gate send,
keeper evidence, transaction-attributed debits, before/after rig and vault
balances, measured delays, units, creation cost and outstanding state.
Receipts carry SHA-256 hashes and are checked by `verify.mjs`.
