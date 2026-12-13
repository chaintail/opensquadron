# Proposal intelligence checks

Import `checkProposal` or an individual `check*` function from `@opensquadron/intel`.
Every result uses the frozen `Finding` contract. The functions perform no network calls,
read no keys, consult no clock, and accept no acknowledgement state.

| Check | Pass | Review | Stop |
| --- | --- | --- | --- |
| `recipient.novelty` | No transfers, or prior executed payments to all recipients | New recipient, missing or stale history | — |
| `program.unknown` | Every instruction is decoded | — | Any undecoded instruction, including one from a familiar program |
| `authority.change` | No control changes | Squadron configuration change | System assign/allocate, token authority/delegate/close |
| `treasury.share` | Share at or below the supplied threshold | Share above threshold, missing or stale valuation | — |
| `payment.duplicate` | No matching payment in the supplied history window | Matching executed or executable pending payment, repeated transfer, missing or stale history | — |
| `data.stale` | All supplied readings within the age limit | No readings, stale bit, old provider/observation time, future timestamp | — |
| `simulation.verdict` | Confirmed result for the requested scope | Missing/unconfirmed pre-approval result | Contradiction, error, wrong scope, or missing/unconfirmed execute result |
| `agent.configProposal` | Current human configuration proposal, or no configuration change | Creator is unknown or the historical role is unavailable | Current agent configuration proposal |
| `endpoint.mismatch` | Matching comparison with account evidence and distinct endpoint hosts | — | Mismatch, empty/invalid account evidence, or endpoints without distinct hosts |

## Input preparation

- The device reads and decodes signing accounts from two independently operated RPC
  endpoints and compares their bytes. Pass the resulting `ProposalView.read` without
  modifying its `match` field. This check consumes that result; it does not repeat the
  byte comparison or establish provider independence. It rejects equivalent hostnames,
  including aliases differing only in casing, a trailing dot, port, scheme or path.
  It cannot tell whether different hostnames share an upstream operator.
- Supply locally decoded proposal actions and a snapshot for the same squadron. The
  snapshot's member classification identifies the creator. A configuration action in
  a vault or batch proposal is still checked; an agent's Initiate permission does not
  exempt configuration proposals.
- Supply `history` as a `Reading<ProposalView[]>` covering the caller's chosen history
  window, including pending and executed proposals. Absence is different from a
  successful empty result. Recipient novelty uses only executed payments. Duplicate
  detection compares source account, destination, mint, decimals and exact amount;
  display symbols and trailing decimal zeros do not affect equality. It excludes the
  current index, other squadrons, drafts, rejections, cancellations, stale active
  proposals and stale configuration proposals. Approved stale vault and batch proposals remain relevant because they
  can still execute. The finding makes claims only within the supplied window.
- Calculate the whole proposal's outgoing share of treasury NAV with
  `@opensquadron/risk` exact helpers, aggregating all outflows before division.
  Pass that percentage as `treasurySharePct: Reading<Exact>`, with the oldest
  contributing timestamps and a stale bit if any contributing valuation is stale or
  incomplete. These checks perform no monetary arithmetic. The comparison is exact
  string comparison of nonnegative decimals, including amounts above 100%. The
  configurable threshold defaults to `25`; equality passes. A missing NAV or missing
  valuation must produce an absent reading, never a fabricated zero percentage.
- `sources` carries the proposal, snapshot and other required input readings with
  their actual observation times, provider times, endpoints and slots. No chain-read
  timestamp is invented from a proposal status timestamp. Supply `now` and `maxAgeMs`
  explicitly. The aggregate also ages history and treasury-share readings before
  using them. The older of observation and provider time controls freshness;
  equality with the age limit passes. Malformed timestamps, invalid decimal strings
  and thresholds outside 0–100 fail input validation. Future timestamps give Review.
- Select `scope: "innerAsVault"` before approval or `scope: "execute"` for execution.
  The aggregate selects only the corresponding proposal field. A top-level result is
  titled **Simulated as vault**; it makes no claim about CPI acceptance, time locks or
  a later keeper fill. A confirmed execute result does not claim keeper settlement.

## Signing behavior

Findings are projections and do not authorize a signature. The signing UI still
performs its device-side reads and simulation gates. In particular,
`ENDPOINT_MISMATCH` is an unconditional Stop: `inputs.acknowledgeable` is `"false"`,
and acknowledgement must never unlock signing after a mismatch. An execute result
must have execute scope and a confirmed verdict before the execute gate opens.

## Validation

`npm -w @opensquadron/intel test` exercises every applicable check/verdict pair,
exact boundaries, lifecycle filtering, source preservation and aggregation using
fixed inputs. `npm run typecheck` checks the complete workspace. The package
entry point is exercised by the tests. No live chain or paid provider is required.
