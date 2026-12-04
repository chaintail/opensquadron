# DEC-FU change request: separate Percolator venue entry point

Owner: `packages/venue-percolator/src/write/decode.ts` (VEN-04 follow-up).
DEC-FU may edit only `packages/decode/**`, so that file is unchanged.

The central `@opensquadron/decode.decodeInstruction` now matches 28/28 F-12
vectors. The independent `@opensquadron/venue-percolator.decode` still matches
22/28 and needs these two source changes:

- Op 19: accept any valid writable destination, retaining the caller's original
  account list. This closes `close_to_other_recipient`.
- Op 23: recognize a single leg with explicit OPEN/CLOSE, a valid side bit,
  positive maximum quantity and a nonzero price limit. Decode the taker's
  portfolio and position side, including CLOSE's position-side semantics.
  This closes `matcher_open_short`, `matcher_open_long`, `matcher_close_short`,
  `matcher_close_long` and `matcher_eth_precision`.

`percolator.ts` in this folder supplies the checked instruction-only decoding
logic and `vectors.test.ts` runs the whole independent corpus. Reuse that
logic within the venue owner's authorized change, preserving the venue's
bilateral view adapter and other existing behavior. RefreshLeg, NETTED,
baskets and absent/unbounded prices must retain raw envelopes.

No new action kind, frozen contract, wording entry or manifest change is
needed for those six cases. The existing F-12 `consumer-check.mjs` explicitly
expects six gaps; its owner must update that diagnostic to require 28/28
when the venue implementation is fixed. Do not mistake its current PASS for
complete consumer compatibility.
