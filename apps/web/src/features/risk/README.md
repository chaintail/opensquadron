# S21 Risk

Route `/s/:multisig/risk`, nav order 35 (after Assets and Proposals, so the phone tab bar reads Overview, Assets, Proposals, Risk). Spec: `docs/design/screens/cut1/S21-risk.md`.

- Reads `useRisk`, `useBalances`, `usePrices` and `useVenueMarkets` only. The stress table is the report's own `stress` rows, formatted; `model.test.ts` and `tests/risk.spec.ts` check it against `calculateStress` from `@opensquadron/risk`.
- Monthly spend is kept on the device per squadron (`spend.ts`). Runway is computed in the browser from the liquid reserves and the spend with `calculateRunwayMonths` (rounded down to one place).
- States: loading skeleton in the final layout, error with retry (nothing cached), stale (error after a good read, with the time of the last good read), old read tag, empty exposure, high concentration, no spend, editing spend, watch-only (same screen).

```
node --test apps/web/src/features/risk/model.test.ts
npx playwright test -c apps/web/src/features/risk/tests/playwright.config.ts
node apps/web/src/features/risk/tests/capture.ts [dir]      # renders, every state at 1280 and 390
```

## Change requests

- Kit: a diverging bar (centre line, spot, perp, net marker). Built locally as `ExposureBar` in `parts.tsx` until it lands.
- Spec words to add to S21: "No exposure yet", "Assets and positions appear here once the vault holds them.", "High concentration", "Cancel" (accessible name), "Showing values from", "old". The spec lists "Leverage" and "Held at venues" in both the metric row and the Margin card; the card here holds Margin use only, so the figures are not shown twice.
- Overview (WEB-04): read the saved spend through `readSpend` from this folder so its Runway cell follows S21.
- Shell (WEB-01): group the rail by "Treasury", "Hedging", "Squadron"; with a flat list Risk sits before Positions.
- Tokens: night palette (night renders wait for it).
