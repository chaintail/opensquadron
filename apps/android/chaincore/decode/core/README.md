# Android instruction decoding

`createDecoderRegistry()` returns a caller-owned registry for System, SPL Token,
Token-2022 base instructions, associated token accounts, ComputeBudget, all three
Memo IDs and Jupiter Perps market requests. It returns the generated contract
`DecodedAction` and `RiskFlag` models. Additional areas register their program
decoders through `InstructionDecoder`; duplicate registrations are rejected.

The signing caller reads the VaultTransaction, lookup tables and token metadata
on the device through the two-endpoint verified-read path before using them here.
This area has no network client and never fetches missing tables or metadata.
Endpoint mismatch remains a signing Stop; the decoder cannot acknowledge it.

Use `StoredMessages.decompile(account.message, verifiedTables)` for a decoded
`VaultTransactionAccount`. For message bytes, `StoredMessages.decompile(bytes,
verifiedTables)` reads the stored Borsh format; pass `Encoding.COMPACT` explicitly
for the create instruction's SmallVec format. Both produce contract `Ix` values
for `registry.decodeAll(instructions, context)`. Lookup ordering is static keys,
all tables' writable keys, then all tables' readonly keys, including loaded
program IDs. Missing tables, invalid headers or indices and trailing bytes abort
the entire decompilation; no partial signing description is returned.

Unchecked token transfers require verified token-account mint and decimal
metadata in `DecodeContext.tokenAccounts`. Checked transfers use the instruction's
mint and decimal count, cross-checking any supplied metadata. All raw amounts,
prices and counters use unsigned `BigInteger` reads; `rawAmount` only places the
decimal point and removes trailing fractional zeroes, without rounding.

Unsupported instructions, Token-2022 extensions, inconsistent metadata and
malformed supported layouts yield `unknown`, with all account metas, all data
bytes in hex and a danger `UNKNOWN_PROGRAM` flag. Invalid base64 or public-key
envelopes throw instead of inventing a raw representation. Authority changes,
delegation, closure and System takeover actions carry their dedicated danger
flags. Registration and raw decoding are independent of wording.

Jupiter supports increase and full/partial decrease market requests for the
pinned SOL, BTC and ETH custodies. Position, request and token addresses, pool,
programs, absent referral sentinel and all sixteen ordered account privileges
are checked locally. Requests retain `settle: keeper`; a full close leaves size
absent because its zero field is an entire-position sentinel. Collateral-only
requests, swaps, referrals, unrepresented options and invalid tags remain
unknown. Custody/mint pins come from the repository's recorded Jupiter account
layouts, and request bytes are checked against the independent published-IDL
vectors. These tests establish decoding, not venue execution or a keeper fill.

`WordingRenderer().describe(action)` renders titles and lines from the shared
wording table. The bundled resource is copied byte for byte from
`packages/decode/src/words/wording.json`; JVM tests reject drift and compare all
contract action and push descriptions with the TypeScript snapshots. A missing
optional field omits its entire line. Wording truncates only displayed unknown
hex; the underlying action retains all bytes. When the shared table changes,
refresh this area's resource from that file before running the gate.

Run static verification on this host:

```sh
python3 apps/android/chaincore/decode/core/check.py
```

Run the authorized CI-box compilation, chaincore JVM tests and debug app build:

```sh
python3 apps/android/chaincore/decode/core/check.py --gate
```

The wrapper invokes `ops/run-box/android-gate.sh` with this worktree and `A-05`,
pins its inputs, waits for the shared CI lock and records hashes and counts in
`proof/acceptance.json`. Only the one-line result is printed. A failure's first
error excerpt is beside the external gate log. No Gradle or Kotlin build runs on
this host. The static check is not a substitute for the gate.
