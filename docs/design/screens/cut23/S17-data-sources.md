# S17 Data sources

Apps: web desktop and web 390 (P0, Cut 2). Not on Android or iOS. Builder: WEB-17 (`apps/web/src/features/market/`), reading `/v1/market/calls` (SRV-08). This drawer is the listing's "visible evidence of a real API call".

## Design intent

1. A judge or signer checks where every market number comes from, and that each provider endpoint was really called a moment ago.
2. First: one group per provider with its status; inside it one row per endpoint with the time of its last live call.
3. The primary action is "Refresh" (↻), which reads the call list again; there is no filled button.
4. Never show an endpoint without its last live call time, and never show a cached reading as live.
5. It should read like a radio log: station, time of last contact, signal good or not.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Tolerance | Token role |
|---|---|---|---|---|---|
| Container | kind | drawer from the right edge, `layout.drawerWidth` **new**, full height | sheet from the bottom, 92% of window height | 0 | `color.surface.overlay`, `elevation.lift` |
| First endpoint row | top edge, fraction of window height | ≤ 0.20 | ≤ 0.28 | 0.01 | |
| Endpoint row | height | ≥ 52 px | ≥ 60 px | 2 | |
| Endpoint name | lines | 1, `type.mono`, wraps at "/" only at 320 px | 2 at most | none | |
| Columns of an endpoint row | count | 4: endpoint, last live call, status, latency | 2 rows: endpoint; then time, status, latency | none | |
| Provider groups | order | CoinMarketCap, Coingecko, Jupiter, Pyth, Solana RPC | same | none | |
| Attribution row | anchor | foot of the Coingecko group | same | 0 | attribution row, line form |
| Call log | rows shown before "Show 50 more" | 50 | 50 | none | |
| Refresh | response | spinner glyph turns within 1 frame; rows update in place | same | none | |
| Hit areas | close, refresh, copy | ≥ 44 px | ≥ 44 px | 0 | `layout.touchTarget` |
| Filled buttons | count | 0 | 0 | none | |

## Must not change

- The top bar price chip that opens the drawer (README shell additions).
- Reading chip text and the "old" form.
- The attribution line and link: exactly the values in the attribution table below, from the G-CG1 file.

## Layout structure

### Desktop 1280 (drawer)

- Head: title "Data sources", ↻ "Refresh" icon button, × "Close". Under the title in `type.monoSmall`: "Read 14:02:11".
- **Provider groups**, each a card:
  - Group head: provider name (`type.heading`), its status glyph and word ("✓ Live", "! Slow", "× Down", "! Cached"), and the cache age on the trailing edge ("Cache 30 s").
  - Endpoint rows: endpoint path in `type.mono` ("/v2/cryptocurrency/quotes/latest"), "Last live call 14:01:58" with the age "13 s" in `type.monoSmall`, the HTTP status as a word and code ("OK 200", "Refused 403", "Limited 429"), latency "182 ms".
  - A row whose endpoint is not served by the current key shows "Not in plan" in `color.text.muted` and no time.
  - CoinMarketCap group: the CMC source chip beside the group name, as the chip appears on values ("CMC").
  - Coingecko group: at its foot the attribution row, line form, with the Coingecko logo before the line (see "Attribution" below).
- **Call log** section under the groups, collapsed: "Call log" with the count "312 calls". Expanded: a table, newest first: time, provider, endpoint, status, latency. "Show 50 more" at the end. Copy as text (⧉) on the section head.

### Web 390 (sheet)

Same order. Endpoint rows become two lines: the path, then time, status and latency spaced on one line. The sheet's grabber and title stay pinned while the content scrolls.

### No server

When the web app runs with no server (public RPC and keyless prices), the drawer lists Jupiter, Pyth and Solana RPC only, each with the browser's own last call; the CoinMarketCap and Coingecko groups are absent.

## Attribution

Taken from `docs/listings/coingecko-attribution.md` section 3 (task G-CG1). `check-attribution.mjs` compares these two cells with that file.

| Field | Value |
|---|---|
| Attribution line | Powered by Coingecko API |
| Attribution link | https://www.coingecko.com/en/api/ |

- Placement: the foot of the Coingecko group, directly under its endpoint rows.
- Form: the Coingecko logo from the Brand Kit (16 px high, unaltered, linked to `https://www.coingecko.com/en/api`), then the line above as a link with the ↗ glyph. One attribution in the group.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Data sources" | `type.title` | 1 | | |
| Read time | `type.monoSmall` | 1 | tabular | |
| Provider name | `type.heading` | 1 | | |
| Status word | `type.label` in status colour | 1 | | glyph first |
| Cache age | `type.monoSmall` | 1 | tabular | |
| Endpoint path | `type.mono` | 1 desktop, 2 at 390 | | breaks only after "/" |
| Last live call | `type.monoSmall` | 1 | tabular | |
| Status code | `type.monoSmall` | 1 | tabular | word then code |
| Latency | `type.monoSmall` | 1 | tabular | |
| Attribution line | `type.caption`, link underlined | 1 | | |
| Call log cells | `type.monoSmall` | 1 | tabular | |

## Data

- `useCallLog` → `CallLogEntry[]` (provider, endpoint, at, status, latencyMs, lastLiveAt).
- `HealthResponse.providers` → `ProviderStatus` (ok, latency, lastLiveAt, reason) for the group heads.
- `MarketData.attribution` for the line and link at run time; it equals the table above.

## States to render

Default with both keyed providers live, one endpoint refused (403 with "Refused 403" and its last good call time), one endpoint limited (429), an endpoint not in plan, provider down, cached only (server serving last good responses), no server, call log expanded, refreshing, 320 px, font scale 1.3.

## Motion

Shared tables. The drawer enters from the right edge (sheet from the bottom on 390): opacity leads by 40 ms, then the slide, `motion.sheetMs`; exit `motion.exitMs`. Refresh: the ↻ glyph turns once per 600 ms while reading; times update in place with the change tint.

## On-screen words

"Data sources", "Read 14:02:11", "Refresh", "Close", "CoinMarketCap", "Coingecko", "Jupiter", "Pyth", "Solana RPC", "CMC", "Live", "Slow", "Down", "Cached", "Cache 30 s", "Last live call 14:01:58", "13 s", "OK 200", "Refused 403", "Limited 429", "Error 500", "182 ms", "Not in plan", "Call log", "312 calls", "Time", "Provider", "Endpoint", "Status", "Latency", "Show 50 more", "Copy", "Copied", "Powered by Coingecko API", "Could not read the call list.", "Try again".

## Test ids

`s17`, `s17-refresh`, `s17-close`, `s17-group-cmc`, `s17-group-coingecko`, `s17-group-jupiter`, `s17-group-pyth`, `s17-group-rpc`, `s17-endpoint-<provider>-<n>`, `s17-endpoint-time`, `s17-attribution`, `s17-attribution-logo`, `s17-log`, `s17-log-more`, `s17-log-copy`.

## Renders

`S17-1280-day-default.png`, `S17-1280-night-default.png`, `S17-390-day-default.png`, `S17-390-night-default.png`, `S17-390-day-refused.png`, `S17-390-day-limited.png`, `S17-390-day-not-in-plan.png`, `S17-390-day-down.png`, `S17-390-day-cached.png`, `S17-390-day-no-server.png`, `S17-1280-day-log.png`, `S17-320-day-default.png`, `S17-390-day-scale130.png`.

## Open decisions

1. **Endpoint names.** Options: the provider's path as called ("/v2/cryptocurrency/quotes/latest"); a short name ("Quotes"). Recommendation: the path, in mono, because it is the evidence a judge compares with the provider's documentation and with `cmc-proof` output.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles", "Attribution" and "Renders" of this file unchanged.
