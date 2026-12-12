# Intelligence (panel on S10, S18 checks)

Specs: `docs/design/screens/cut23/S18-intelligence.md`, `docs/design/screens/cut1/S10-proposal-detail.md`. Panel folder: `apps/web/src/panels/intel/panel.tsx`.

## Design intent

- A signer learns, before signing, whether two price sources and the non-market checks agree with what the proposal allows. The panel reads like a preflight list: one verdict, the number that decided it, the tolerance, one row per check.
- First seen: the verdict chip and "1.9% under market". One action: "All N checks" opens S18; S18's one filled button is "Run again". The panel never replaces S10's simulation bar and never signs.
- Never a verdict without the readings that produced it; a Stop reaches the dock's acknowledgement gate.

## Reference prices

The swap minimum and the perpetual order limit use only the direct reference for that mint or that unique, active venue market. A missing, ambiguous, stale or invalid read produces Review. A failed refresh preserves a prior Stop. The tolerance control can still re-evaluate the same observation.

Source comparisons use the current provider readings and recalculate the gap locally. The expandable price section reports missing providers and shows exact quotes. Those additional observations never set the minimum or the limit. A shared price guard lets the dock and sign sheet evaluate the trade separately from the proposal projection. The sign sheet must use its own decoded actions.

## Numeric targets (checked by `tests/intel.spec.ts`)

| Element | Property | 1280 × 800 | 390 × 844 | Tolerance |
| --- | --- | --- | --- | --- |
| Check row | height | ≥ 48 px | ≥ 56 px | 0 |
| Verdict row | lines | 1 | 2 | none |
| Panel top after scrolling to it | fraction of window height | ≤ 0.20 | ≤ 0.20 | 0.01 |
| S18 tolerance control | top edge / window height | ≤ 0.22 | ≤ 0.24 | 0.01 |
| Tolerance segment | width | ≥ 44 px | ≥ 44 px | 0 |
| S18 filled buttons | count | 1 | 1 | none |
| Page | horizontal scroll at 320 px | none | none | 0 |

## Data

- `useIntel` serves every check. The price checks are judged again in the browser by `@opensquadron/intel` (`checkMarket`) from `usePrices`, `usePools` and `useVenueMarkets`, with the tolerance set on S18; when those are not readable the served price checks stand. An endpoint mismatch is judged from the proposal's own read (`checkEndpointMismatch`).
- The tolerance is one of 25, 50, 100, 200 basis points per squadron, held on this device (`tolerance.ts`). The member-signed message that would publish it (S11, as a policy change in S23) is not built; S18 says "Saved on this device".
- Check ids are INT-02's (`market.swapMinimum`, `market.perpLimit`, `market.poolDepth`, `market.providerSpread`) and INT-01's; `market.minReceived` of the contract fixtures reads as `market.swapMinimum`.

## Tests

- `model.test.ts`: the 1.9% and 0.1% swaps through the real checks, the tolerance presets, panel row selection, number formats, the stored tolerance.
- `tests/intel.spec.ts` (Playwright, 390 and 1280): `npx playwright test -c apps/web/src/features/intel/tests/playwright.config.ts`. The harness serves edited fixture data (`tests/data.ts`); `tests/shots.ts` captures every state.

## Change requests

- `features/proposals` (dock, `isFlagged`): an intelligence Stop must lock the dock's gate. The dock gates on the proposal's danger flags only; export a hook from this folder or read `useIntel` there. The tests carry the danger flag on the Stop proposal, as the server projects it.
- `features/proposals` (verdict bar): a tap scrolls to `#s10-panel-intel-anchor` (the panel's `scroll-margin-top` puts it in the top fifth).
- `packages/ui-web` (D-03): verdict chip, reading chip with provider names "CMC" and "Coingecko", check row, attribution row, segmented control, `refresh` and `out` glyphs. Built here in `parts.tsx` until they land.
- S11 and the policy store: the signed tolerance change.
