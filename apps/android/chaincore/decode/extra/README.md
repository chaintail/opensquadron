# Android extra decoders

`opensquadron.chaincore.decode.extra` adds Squads v4 configuration-action decoding
and Jupiter Aggregator v6 exact-in swap decoding on top of `decode/core`.

## Squads config actions

- `describeConfigActions(actions, snapshot, context)` produces one `DecodedActionConfig`
  per action in execution order, carrying `before` and `after` wording that reflects
  every preceding action in the same proposal.
- `configProposalFlags(creator, snapshot)` raises `AGENT_CONFIG_PROPOSAL` (`danger`,
  `advisory`) whenever the proposal creator holds Initiate-only permissions on chain.
- `decodeConfigTransaction(info, snapshot, context)` verifies canonical base64,
  Squads v4 account ownership, `ConfigTransaction` discriminator, multisig equality,
  and local transaction PDA derivation before mapping all seven Squads config actions.

## Jupiter Aggregator v6 swap

- `createExtraDecoderRegistry()` (or `registry.registerExtraDecoders()`) registers
  `JupiterSwap` for `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`.
- Supports exact-in `route`, `shared_accounts_route`, `route_v2`, and
  `shared_accounts_route_v2` across the on-chain Jupiter v6 IDL `Swap` variants.
- Computes `minBuyAmount` from `quoted_out_amount` and `slippage_bps` with explicit
  floor rounding (`roundDown`: `floor(quotedOutAmount * (10_000 - slippageBps) / 10_000)`)
  using `BigInteger` so the guaranteed minimum received is never overstated.
- Verifies `event_authority`, `program`, `program_authority` and program ATAs (for
  shared-accounts routes), signer ownership of the destination ATA, absent redirect
  and platform-fee sentinels, zero platform and positive-slippage fees, valid route
  step shares, and verified `DecodeContext` asset metadata.
- Unsupported instructions (`exact_out_route*`, `*_with_token_ledger`,
  `*_with_attestation`), missing or conflicting metadata, redirected outputs, fees,
  and malformed bytes return `null` so `DecoderRegistry` retains the full raw
  `unknown` action and `UNKNOWN_PROGRAM` danger flag.

## Verification

Run the CI-box Android gate from the worktree root:

```sh
ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-05b A-05b
```
