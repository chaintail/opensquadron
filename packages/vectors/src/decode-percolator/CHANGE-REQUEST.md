# Integration requests

Apply `contract-cr` when integrating the new
`packages/vectors/out/decode-percolator/` corpus and manifest. The task graph
assigns these paths to F-12, and the frozen-output guard requires this label
for additions. No shared contract, existing vector, manifest or lockfile is
changed.

Request to the Percolator decoder owner: run this independent corpus through
the public `decode` function. The consumer instrument is
`node packages/vectors/src/decode-percolator/verify.mjs consumer`.
`proof/consumer-compatibility.json` records 22/28 matching cases, with these
six gaps:

- `close_to_other_recipient`: op 19 permits a destination other than the signing
  authority. Decode portfolio closure with that destination; preserve its
  original writable account in the instruction shown to the signer.
- `matcher_open_short`, `matcher_open_long`, `matcher_close_short`,
  `matcher_close_long`, `matcher_eth_precision`: single-leg op 23 with explicit
  OPEN/CLOSE and nonzero limit has enough instruction data for a semantic
  action. Decode its side, market, requested maximum base quantity, price bound
  and taker portfolio. CLOSE true means reducing a long; it does not mean buy.

Keep the raw envelope for NETTED, multi-leg baskets and omitted/unbounded
prices under the current frozen contract. A future semantic action for those
operations, or for RefreshLeg, belongs in a separately reviewed contract
request. None is needed to consume this corpus. F-12 does not change consumer
implementation files.
