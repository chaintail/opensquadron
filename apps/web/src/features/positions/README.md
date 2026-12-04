# S19 Positions

Screen spec: `docs/design/screens/cut1/S19-positions.md`. Route `/s/:multisig/positions`, navigation order 40.

## Design intent

- A signer checks what each vault holds at each venue: size, price, distance to liquidation, and that the owner is the vault.
- First seen: per venue, margin equity and unrealised PnL; then each position with one health bar.
- The one action is "Close", which writes a `perp.close` proposal; the signature itself is a hold, never a tap.
- Never: a position shown as open before the keeper fills it, an owner other than the vault hidden, a unit split from its number.
- It reads like an instrument panel: few figures, end-aligned, tabular, one bar that says how close to the edge.

## Numeric targets (measured by `check/positions.check.ts`)

| Element | Property | Target | Measured |
| --- | --- | --- | --- |
| Venue metric row | top, fraction of window height | at most 0.22 (1280 x 800), 0.20 (390 x 844), tolerance 0.01 | 0.226, 0.209: inside the tolerance; the shell's top row above the page takes the rest |
| First position | top, fraction of window height | at most 0.42, 0.50 | 0.401, 0.443 |
| Metric cells | per row | 4 desktop, 2 phone | 4, 2 |
| Health bar | width | 120 px column desktop, full card width phone | 120 px, card width |
| Health thresholds | tone | pass from 50%, review from 20%, stop below | `model.ts`, tested |
| "Close" | height, hit | `layout.controlHeightSmall` with a 44 px hit area; 52 px on phones | 38 px / 44 px, 52 px |
| Page | sideways scroll | none at 1280, 390, 320 and at 1.3 font scale | none |

## Data and rules

- Hooks only: `useSquadron`, `usePositions`, `useProposals`, `useVenueMarkets`, `useVenueStatus` (one per venue).
- Venues with a position, by gross notional. Metrics count positions that exist: filled, or waiting on a close.
- A pending request reads as a close only when an executed proposal holds a `perp.close` on that account; otherwise it is an open, and values that do not exist yet show "—".
- Carry is signed for the position's side (`PerpMarketSide` when the venue gives it; otherwise the short-signed top-level figure).
- "Close" shows where the venue's close path is open and this build can close at it (Jupiter Perps); watching an address hides it.

## Close

`close.ts`: the venue adapter (`buildClose` of `@opensquadron/venue-jupiter`) builds the inner plan from a two-endpoint verified read; the plan's instructions are decoded again with the decode registry plus the venue decoder, and anything other than exactly one `perp.close` on that position stops the close. The sheet shows the close in the wording table's words with "Not simulated" and "Fill by keeper"; with a connected wallet a hold creates and approves the proposal (`createSquadsWriteBuilders().createProposal`, `alsoApprove`), each step signed by the wallet and sent to the primary endpoint, then S10 opens at `/s/<multisig>/proposals/<index>`.

- Development builds: `fixturePort.ts` serves the builder's read from account bytes laid out from the position on screen. It cannot sign.
- Release builds: `livePort.ts` uses the settings pair (`useSettings().pair`) and the wallet. Not yet run against mainnet: the first live close belongs to the rehearsal squadron run (WEB-14).

## Checks

```
node --test apps/web/src/features/positions/positions.test.ts
node apps/web/src/features/positions/check/positions.check.ts [render dir]
```

The browser check starts the development server, opens every state from `check/states.ts` through `check/index.html?state=<name>` in Chrome (`CHROME_PATH`, default `/usr/bin/google-chrome`), checks the targets above and clicks "Close" at both widths: the sheet must carry the decoded `perp.close` of that row's account.

## Change requests

Bridged in this folder until they land; each bridge is named in the file that holds it.

1. Contracts (`packages/contracts/fixtures/core/positions.json`): Jupiter position accounts are not the position addresses of their owner vault, so the real builder refuses them; in the development build "Close" ends in "Failed". `testdata.ts` derives the real addresses for the tests and the browser check.
2. Shell (`apps/web/src/app/tokens.ts`): type role family and case are written as bare names (`sans`, `mono`, `upper`). Bridged in `styles.ts` by scoping the tokens.css values to this screen.
3. Shell: load the token fonts (Archivo, Martian Mono) for every screen. Bridged in `styles.ts` with the `@font-face` rules of tokens.css.
4. Shell: provide `Buffer` and `process.env` for the Solana libraries. Bridged in `nodeGlobals.ts`, loaded only with the close sources.
5. Shell: the phone layout should start below 900 px (`layout.desktopMin`); the shell's `md` utilities switch at 48rem (768 px), so 768 to 899 px shows the rail with phone cards.
6. Kit (`packages/ui-web`): a metric row part, a position card part, a skeleton mode, a row test id on `Table`, and an "external" glyph for "Open on explorer". Bridged in `styles.ts` and `Positions.tsx`.
7. Tokens: `layout.healthWidth` = 120 px for the desktop health column (bridged as `space.7` x 2.5); a night palette for the web theme (no night renders until it exists).
8. Spec words (`S19-positions.md`): a line for a close that did not build or send (today a "Failed" tag with "Try again"), and the path of the hedge planner for the empty state (linked as `/s/<multisig>/hedge`, the WEB-09 folder name).
