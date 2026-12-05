# Android Phoenix instruction decoder

`PhoenixDecoder` implements `InstructionDecoder` for the pinned Phoenix Eternal
(`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`) and Ember
(`EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy`) mainnet programs. Register both programs
on a caller-owned `DecoderRegistry` with `createDecoderRegistry().registerPhoenix()` or
`PhoenixDecoder.register(registry)`, and decode full transaction instruction sequences with
`registry.decodeAllWithPhoenix(instructions, context)` or `PhoenixDecoder.decodeInstructions(instructions)`.

Decoding is pure and local: no network client, server state or account cache participates.
All raw u64 quantities, collateral amounts and tick prices use `BigInteger` and `rawAmount`
without floating-point conversion.

## Supported instructions

| Program | Instruction | Semantic action |
| --- | --- | --- |
| Associated Token | `CreateAssociatedTokenAccount` / `CreateIdempotent` (canonical Phoenix mint) | `token.account.create` |
| Ember | `EmberDeposit` | `perp.collateral` (`deposit`, USDC, checks owner USDC/Phoenix ATAs and pinned Ember state/vault) |
| Ember | `EmberWithdraw` (`Some(amount > 0)`) | `perp.collateral` (`withdraw`, USDC); `None` stays `unknown` |
| Eternal | `DepositFunds` | `perp.collateral` (`deposit`, USDC, checks Phoenix ATA, global vault and contiguous GTI/ATB arenas) |
| Eternal | `WithdrawFunds` | `perp.collateral` (`withdraw`, USDC, checks perp asset map, global vault, Phoenix ATA, arenas and withdraw queue) |
| Eternal | `PlaceMarketOrder` (ImmediateOrCancel, bounded nonzero price, SOL/BTC/ETH) | `perp.open` / `perp.close` (`sync`, checks market and derived spline collection PDA); unbounded price stays `unknown` |
| Eternal | `RegisterTrader` and all other ops | Lossless `unknown` envelope with `UNKNOWN_PROGRAM` |
| SPL Token | `Approve` / `ApproveChecked` | Single-instruction decode maps pinned Ember-state approval on the owner's canonical Phoenix-token ATA to `perp.collateral` (`withdraw`). Sequence decode collapses `[Approve(EMBER_STATE), optional CreateUsdcAta, WithdrawFunds, EmberWithdraw]` with exact matching amounts into `perp.collateral` (`withdraw`) with no flags; any other delegate, wrong token account, excess approval or standalone approval emits `token.authority` (`approve`) with `TOKEN_DELEGATE_OR_CLOSE`. |

## Verification

Compilation and JVM tests run through the CI-box Android gate:

```sh
ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-20 A-20
```
