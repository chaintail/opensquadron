# Jupiter request builders

`buildOpen`, `buildClose`, `buildOuterPrelude`, `decode`, `settlement` and
`explainError` implement the corresponding frozen `PerpsVenue` methods. VEN-01
can compose these exports with its read methods through the package index.

Open requests support SOL, BTC and ETH, with USDC collateral for shorts and the
custody token for longs. The caller supplies an existing, funded vault ATA.
Longs require the collateral already in token form (including wrapped SOL).
Builders never send a transaction, wrap SOL, fetch a quote, or choose a new
price. The plan copies the quote's absolute limit into instruction bytes.
Changing a quote later cannot change the plan. Full closes encode
`entirePosition: Some(true)` and omit size from the decoded action, because
that size is decided when the keeper fills. Partial closes encode a fixed USD6
size and retain collateral; their raw size rounds down. Price bounds round
inward to the accepted band. Values never pass through a floating point amount.

The request counter is the Squads transaction index as a u64. One request for a
particular position and change direction is allowed per Squads transaction.
No lookup table or ephemeral signer is needed. The empty outer prelude reserves
300,000 compute units. Position and custody inputs used for close or native
collateral conversion come from `Rpc.readVerified`; endpoint disagreement stops
the builder. Projections of prices are explicitly recorded in `priceBand`.

The decoder checks the complete instruction, all account addresses and flags,
the position and request PDAs, option tags, lengths, supported markets, and
numeric invariants. Unsupported instructions return null, including malformed
inputs. The request mint must be the collateral custody's mint: USDC for shorts,
and for longs the pinned market mint (`CUSTODY_MINTS`: wrapped SOL, the BTC and
ETH custody mints recorded in the F-07 snapshot). Builders refuse a verified
custody account whose mint differs from that pin. Short collateral is shown as
USDC; native long collateral is shown in its mint's token units. All prices and USD sizes have six decimals on chain.

`explainError(6015)` returns `notFilledYet` for the measured close-before-fill
path. The pinned IDL calls 6015 `InvalidArgument`; it is not a diagnosis for
all arbitrary Jupiter instructions. Error 6033 is `CPINotAllowed`, mapped to
`venueRefusesFill`. Unknown errors return null.

Settlement is a read-path tracker. Call it once while the request is pending,
then continue polling with the same execution signature and RPC endpoint. It
reads the actual pool request lifetime and the request's creation time; the
multisig time lock does not consume that window. A live, unexecuted request is
`pending` or `refundPending` after its deadline. A directly observed executed
request is `filled`. After cleanup, the exact requested position change and
update time distinguish a fill from a request closed with an unchanged position
(`refunded`). No keeper or refund signature is invented. Concurrent changes
that do not match this transition produce `SETTLEMENT_AMBIGUOUS`. Observe one
outstanding request per position; attribution across concurrent requests needs
transaction history.

Observations are held in a bounded, 256-entry process-local cache. A first poll
after cleanup, process restart, or eviction returns `SETTLEMENT_UNOBSERVED`.
Missing accounts alone never mean filled or refunded. Terminal observations are
retained until eviction. The frozen RPC contract exposes signature statuses
but no transaction history, so stateless reconstruction and concurrent request
attribution require a contract change to expose keeper transaction evidence.

The independent byte oracle is the on-chain IDL inside the integrity-checked
F-07 snapshot, converted from legacy IDL notation to Anchor 0.32 notation in test
code. The production code does not import the testkit. Run:

```
npm -w @opensquadron/venue-jupiter test
npm run typecheck
```

These tests prove instruction parity and local Squads execution against the
pinned program. G-J1 and VEN-02b own live keeper fill, refund and close evidence.
Account semantics reference: https://developers.jup.ag/docs/perps/position-request-account
and https://developers.jup.ag/docs/perps/position-account . The pinned on-chain
IDL is authoritative for binary layouts; documentation can lag it.
