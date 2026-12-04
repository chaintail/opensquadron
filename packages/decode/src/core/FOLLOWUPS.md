# DEC-FU decoder follow-ups

The default `@opensquadron/decode` registry now recognizes the current Memo
deployment, `Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH`. All 95 F-05
core vectors match their exact expected actions, including all three Memo
deployments, empty text, UTF-8 and signer order.

Percolator's pinned round-4 program is registered in the same registry.
`decodeInstruction`, `decodeInstructions` and `decodeStoredMessage` therefore
use it without a custom registry. All 28 independent F-12 vectors match,
covering ops 5, 6, 7, 10, 11, 19 and 23. Twenty vectors have semantic actions;
the other eight deliberately keep the contract's lossless `unknown` action
and its warning: RefreshLeg, at-mark bilateral trade, NETTED matcher trades,
multi-leg baskets and an unbounded matcher price.

Single-leg matcher OPEN/CLOSE actions expose the taker's portfolio, position
side, requested maximum base quantity and explicit price bound. CLOSE's side
bit names the position being reduced. It is not interpreted as buy/sell.
Quantities, prices and collateral use integer reads and exact decimal strings,
including values above 2^53 and u64 maximums. Supported semantic instructions
check their lengths, account order, privileges and pinned deployment identities.
Unknown envelopes preserve all original accounts, privileges and bytes.

Portfolio closure accepts a writable rent recipient different from the
authority. Decoding leaves the caller's original instruction untouched,
including that destination. The current `perp.account` contract has no
destination field; consumers must retain the instruction when showing its
account list to the signer.

No action kinds were added. Existing `perp.account`, `perp.collateral`,
`perp.open`, `perp.close` and `unknown` entries in the wording table apply;
the F-12 regression tests render every semantic action through that table.

The existing public `@opensquadron/venue-jupiter.decode` already matches all
12 F-10 vectors, including full/partial closes and precision boundaries.
It needs no decoder change. This does not register Jupiter in the core registry.

The separate public `@opensquadron/venue-percolator.decode` remains at 22/28:
its source is outside DEC-FU's allowed paths. `CHANGE-REQUEST.md` names the
six remaining venue-entry-point gaps. The central registry's 28/28 result
must not be presented as a repaired venue-package result.

Reproduce the regression coverage with:

```
npm -w @opensquadron/decode test
npm run typecheck
node scripts/verify.mjs --offline
```

The exact additional compatibility instrument (including Jupiter and the
unchanged Percolator venue entry point) is preserved as evidence source:

```
mkdir -p /tmp/dec-fu
node --input-type=module < packages/decode/src/core/proof/dec-fu/followups-source.txt
```

`proof/dec-fu/evidence.json` pins the changed source files, immutable vector
inputs and command receipts. All evidence is offline codec/test evidence;
no real transaction, keeper fill, VM, paid API or production RPC was used.
