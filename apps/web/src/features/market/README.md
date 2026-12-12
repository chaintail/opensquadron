# S16 Market and S17 Data sources

Specs: `docs/design/screens/cut23/S16-market.md` and `S17-data-sources.md`. Routes: `/s/:multisig/market` (navigation order 45), `/s/:multisig/market/:symbol` (one asset's stats) and `/s/:multisig/data-sources` (the market screen with the drawer open).

## Design intent

- S16: a signer sees how the held assets moved today and the mood of the whole market, each price with its provider and age. The strip is one row (at most 72 px at 390 px, 148 px cells with a half cell showing), 4 asset cells before sideways scroll on desktop, cells at least 44 px, no filled button, no layout shift from skeleton to data. On an asset page the first value is at most 0.45 (phone) and 0.40 (desktop) of the window height.
- S17: a judge or signer checks that each provider endpoint was really called a moment ago. First endpoint row at most 0.28 (phone) and 0.20 (desktop) of the window height, rows at least 60 and 52 px, 44 px hit areas, a drawer on the right edge on desktop and a sheet from the bottom on a phone. A retained answer is "Cached", never "Live".

## What is here

| File | Part |
| --- | --- |
| `Strip.tsx` | the market strip: asset cells, global cells with the fear and greed scale, the peg row, the attribution line; `MarketStrip` is the part S05 takes |
| `Stats.tsx` | market stats of one asset: price with its chip, day change, the three largest pools, mark and liquidity value; `AssetMarketStats` is the part S06's asset detail takes |
| `Sources.tsx` | the S17 drawer: provider groups, endpoint rows, refresh, the call log with copy |
| `Market.tsx` | held assets, the comparison, asset details and the sources drawer |
| `model.ts` | held assets, day change, short money, fear bands, peg, reading chips, provider groups and their status; tested in `model.test.ts` |
| `parts.tsx` | reading chip, refresh and opens-outside glyphs, attribution line (bridged kit parts, below) |

Primary readings use the hooks in `src/data/api`, including `useBalances`, `usePrices`, `usePriceHistory`, `usePools`, `useGlobalMarket`, `useCallLog`. Groups of S17: the server's call list fills CoinMarketCap and Coingecko; the browser's own price readings fill Jupiter and Pyth; the last squadron read through the read endpoint (host only, never the URL) fills Solana RPC. With no server the first two groups are absent.

An endpoint answered 402 or 403 and never live is "Not in plan". A group is "Live" when an endpoint answers, "Slow" at 2,000 ms or more, "Cached" when none answers but one did before, "Down" when none ever did.

## Price checks

The first four holdings have day-change cells. The comparison lists every held mint. Verified mint and decimal pairs use their canonical symbol. Other asset links use the full mint and show that mint in the expanded row. Balances with incomplete prices stay unvalued.

`PriceComparison.tsx` and `PriceNotice` use the opt-in `data/market` provider. Comparison readings never change the vault or a proposed transfer. Old and future-dated readings are excluded. The gap is the high minus the low across current providers, divided by the reference price and rounded up to the next basis point. Expand a row for exact prices, individual ages and missing sources. The local fixture scenario `gap` contains three readings with inconsistent server metadata to exercise the independent calculation.

The sources drawer shows public path components only. An old successful call becomes cached after two minutes. The replay test pins the browser clock to the server’s recorded calls.

## States built

Strip: loading (the real cells as stand-ins), ready, old reading, off peg, no fear and greed index, no global figures, no market data at all (empty page; the strip alone is absent), error with Try again, last good values after a failed refresh, watch-only (same view; nothing here signs). Drawer: loading, default, refused, limited, not in plan, down, cached, slow, no server, call list error with Try again, log collapsed, log open with 50 rows and Show 50 more, refreshing.

## Checks

```
node --test apps/web/src/features/market/model.test.ts
npx playwright test -c apps/web/src/features/market/e2e/playwright.spec.config.ts
SHOTS_DIR=/tmp/claude-1000/opensquadron-shots/WEB-17 npx playwright test -c apps/web/src/features/market/e2e/playwright.spec.config.ts shots.spec.ts
```

`e2e/market.spec.ts` runs on the local data set at 1280 and 390 px, numeric targets included. `e2e/server.spec.ts` reads the call list over the wire from `e2e/testsupport/local-server.ts`: the real CoinMarketCap adapter and call log of `@opensquadron/market` behind a `/v1/market/calls` route that answers as the server's does (its `lastCalls`, mirrored because web code cannot import server code), with the provider's answers replayed from saved responses. It needs no key and calls no provider. The drawer lists each endpoint the adapter called with its call time, status and latency.

Left: the same drawer against a deployed server with a live CoinMarketCap key (`CMC_API_KEY`), which belongs to WEB-26 and the `cmc-proof` script.

## Change requests

- **D-01** (`packages/ui-tokens`): `layout.drawerWidth` (the drawer reads it first and falls back to `layout.queueMax`), `layout.marketCell` (148 px; written as 0.38 of `layout.phoneWidth` until it lands).
- **D-03** (`packages/ui-web`): a reading chip with the provider names "CMC", "Coingecko" and the "old" form (the kit's `SourceChip` writes "CoinMarketCap"); the `refresh` and `out` glyphs; the attribution row; a right-edge drawer. `parts.tsx` and the end of `market.css` bridge them.
- **WEB-04** (S05 Overview): show `MarketStrip` from `features/market/index.ts` between the metric grid and "Needs you".
- **WEB-05** (S06): show `AssetMarketStats` in the asset detail.
- **WEB-01** (shell): the SOL price chip in the top bar opens `/s/:multisig/data-sources`; the "More" sheet lists Data sources. A feature folder can list one entry in navigation only, so Data sources is reached from the Market screen until then.
- **Contracts owner**: no hook serves market cap or 24 hour volume (`TokenInfo`), so those two rows of S16 are not drawn. No hook serves a price per provider or the gap between providers, so the spread mark and the two-provider price rows are not drawn: a reading carries one source. A `useTokenInfo` hook and a composite price hook (the server's `/v1/market/composite` already answers both) would complete them.
- **Brand Kit file**: the Coingecko logo SVG is not in the repository. The attribution is the text line of the G-CG1 file with its link (option 4 of the provider's guide); the logo form of S16 and S17 waits for the file from MKT-01.
- **D-04** (words): S16 lacks "No market data yet", "Prices and market figures appear here once a vault holds assets.", "Open assets", "Could not read the market.", "No market data for <symbol>", "Only assets a vault holds are listed."; S17 lacks "No live call", "No answer". The endpoint row of S17 is two lines at both widths: a 420 px drawer cannot hold four columns.
