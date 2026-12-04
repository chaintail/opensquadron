# Android Percolator instruction decoder

`PercolatorDecoder` implements `InstructionDecoder` for the pinned Percolator Round-4
program (`EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB`). Register it on a caller-owned
`DecoderRegistry` with `createDecoderRegistry().registerPercolator()` or
`PercolatorDecoder.register(registry)`. For bilateral counterparty viewing where a
vault sits on the short side of an op-11 trade, register
`PercolatorDecoder.bilateral(counterpartyPortfolio)`.

Decoding is pure and local: no network client, server cache or account state is read.
Every raw u64 quantity, collateral amount and price uses `BigInteger` and `rawAmount`
at 6 decimal places without floating-point conversion.

## Supported instructions

| Op | Instruction | Semantic action |
| --- | --- | --- |
| 5 | `InitPortfolio` | `perp.account` (`create`) |
| 6 | `DepositCollateral` | `perp.collateral` (`deposit`, USDC, checks authority ATA and derived DEX vault PDA) |
| 7 | `WithdrawCollateral` | `perp.collateral` (`withdraw`, USDC, checks authority ATA and derived DEX vault PDA) |
| 10 | `RefreshLeg` | Lossless `unknown` envelope through `DecoderRegistry` |
| 11 | `Trade` (bilateral) | `perp.open` / `perp.close` (`sync`, nonzero `qty` and `execPrice`; `0` at-mark stays `unknown`) |
| 19 | `CloseAccount` | `perp.account` (`close`; allows any writable rent destination and leaves original `Ix` intact) |
| 23 | `TradeWithMatcher` | Single-leg `OPEN`/`CLOSE` with explicit nonzero `limitPrice` -> `perp.open` / `perp.close`; `NETTED`, multi-leg baskets and unbounded prices stay `unknown` |

All supported layouts verify exact instruction length, ordered signer/writable
privileges, pinned deployment addresses (`DEX`, `DEX_VAULT`, `LP`, `MATCHER`,
`MATCHER_CONTEXT`, `USDC_MINT`, `BTC`/`ETH` markets) and account uniqueness for op 23.
Unsupported opcodes, tampered accounts and malformed layouts return `null` so
`DecoderRegistry` emits `unknown` with every account meta, raw hex bytes and the
`UNKNOWN_PROGRAM` danger flag.

## Verification

Compilation and JVM tests run through the CI-box Android gate:

```sh
ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-05p A-05p
```
