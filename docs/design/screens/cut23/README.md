# Cut 2 and Cut 3 screen specs

One file per screen and per card. Cut 2 adds market data and the intelligence checks; Cut 3 adds the policy, the agent, the ChatGPT cards and the iPhone app. Read `../cut1/README.md` first: its frames, look, token roles, shell, shared components, number formats, loading rules, motion table, test id rule and render naming all apply here unchanged. This page adds only what Cut 2 and Cut 3 need.

| Id | File | Web desktop | Web 390 | Android | iOS | Builder tasks |
|---|---|---|---|---|---|---|
| S08 | [S08-swap.md](S08-swap.md) | yes | yes | no | no | WEB-15 |
| S16 | [S16-market.md](S16-market.md) | yes | yes | read | read | WEB-17, A-16 (read) |
| S17 | [S17-data-sources.md](S17-data-sources.md) | yes | yes | no | no | WEB-17 |
| S18 | [S18-intelligence.md](S18-intelligence.md) | yes | yes | read | read | WEB-16, A-16 |
| S22 | [S22-agents.md](S22-agents.md) | yes | yes | read | read | WEB-19, A-18 |
| S23 | [S23-policy.md](S23-policy.md) | yes | yes | read | read | WEB-18, A-18 |
| S24 | [S24-agent-run.md](S24-agent-run.md) | yes | yes | read | no | WEB-19, WEB-23, A-18 |
| S25 | [S25-briefing.md](S25-briefing.md) | yes | yes | read | no | WEB-19, A-18 |
| S27 | [S27-ai-apps.md](S27-ai-apps.md) | yes | yes | no | no | WEB-25 |
| C1 | [C1-treasury-card.md](C1-treasury-card.md) | ChatGPT | | | | MCP-03 |
| C2 | [C2-proposal-card.md](C2-proposal-card.md) | ChatGPT | | | | MCP-03 |
| C3 | [C3-risk-card.md](C3-risk-card.md) | ChatGPT | | | | MCP-03 |
| C4 | [C4-draft-card.md](C4-draft-card.md) | ChatGPT | | | | MCP-03 |
| iOS | [ios.md](ios.md) | | | | S01 to S03, S05, S06, S09 to S11 | I-01, I-05, I-06 |

Detail panels live in the file of the screen they open: the intelligence panel of S10 in S18, the "Why" panel of S10 in S24.

`node docs/design/screens/cut23/check-attribution.mjs` checks that the attribution line and link written in S17, S23 and C1 equal the line and link in `docs/listings/coingecko-attribution.md`.

## How a screen file reads

The thirteen sections of `../cut1/README.md`, in the same order. Every screen file adds an "Android" or "iOS" block under Layout structure when it ships there.

## Words for a weak reader

The owner judges every build on his phone. These rules sit on top of the plan's craft rules and bind every word list here.

- Short concrete words. A label is a noun ("Minimum received"), a button is a verb ("Create proposal"). At most 6 words in a caption.
- Numerals with units, always: "0.50%", "4 s", "3 tranches", "$4,210,000". Never "a few", never a number spelled out.
- No separator dots between items. Items sit apart by `space.2`, or on separate rows.
- Hints are glyphs, not sentences. The glyph set below is the only one; each glyph keeps its accessible name.
- No sentence explains the screen. A term that needs an explanation gets a dotted underline that opens a one-line definition.

| Glyph | Kit icon | Means | Accessible name |
|---|---|---|---|
| ✓ | `check` | passed, matches, cleared | "Passed" |
| ! | `bang` | look twice | "Review" |
| × | `x` | stop, failed, never | "Stop" |
| → | `right` | before to after | "to" |
| ↑ ↓ | `up`, `down` | above or below a reference | "above", "below" |
| ↻ | `refresh` **new** | read again | "Refresh" |
| ⧉ | `copy` | copy | "Copy" |
| ↗ | `out` **new** | opens outside the app | "Opens in a new tab" |
| dart outline | `dart-o` | the agent | "Agent" |

## Frames

The Cut 1 frames, plus:

| Frame | Size | Used for |
|---|---|---|
| iPhone | 393 × 852 pt and 375 × 667 pt (smallest supported) | iOS specs; render names `i393`, `i375` |
| ChatGPT card | inline width 360, 560 and 760 CSS px; height grows with content | C1 to C4; render names `c360`, `c560`, `c760` |

## Shell additions

The Cut 1 shell gains an entry only in the build that ships the screen behind it.

### Desktop rail

- "Treasury": Overview, Assets, Proposals, then **Swap** (Cut 2).
- "Hedging": unchanged.
- **"Agent"** group (Cut 3), between "Hedging" and "Squadron": Agents, Policy, Briefing. The group placard carries the dart outline in `color.machine.base`.
- Below the groups: Settings, **AI apps** (Cut 3), Proof.
- Top bar: the SOL price chip gains a second provider when Cut 2 ships ("CMC 8 s"); a press on it opens S17.

### Web 390

- Tab bar unchanged (Overview, Assets, Proposals, Risk, More).
- "More" sheet adds Swap and Data sources (Cut 2); Agents, Policy, Briefing and AI apps (Cut 3), in that order, above Settings.

### Android

- Cut 2: no new tab. S16 shows on Home; S18 opens from the intelligence panel of S10.
- Cut 3: a fifth bottom tab **Agents** (S22, with S23, S24, S25 pushed from it). Proposals keeps its badge.

### iOS

See [ios.md](ios.md).

## Shared components added

Built once in `packages/ui-web` (D-03), the Android kit and the iOS kit (I-01).

### Verdict chip

- Three states, fixed text: "Pass" (`color.verdict.pass`, ✓), "Review" (`color.verdict.review`, !), "Stop" (`color.verdict.stop`, ×). The glyph comes first; the colour is never the only cue.
- `type.tag`, height `layout.tagHeight`, `radius.pill`, wash of its hue behind ink or hue text.

### Reading chip

The Cut 1 source chip, extended: provider and age, "CMC 8 s", "Coingecko 12 s", "Pyth 4 s". After the reading's freshness limit it turns `color.verdict.review` and reads "CMC 6 min old". A reading with `stale: true` from the server shows the same "old" form. Provider names on chips: "CMC", "Coingecko", "Pyth", "Jupiter", "Chain".

### Spread mark

Two providers more than the policy's provider-spread cap apart (Cut 2 default 100 bps until a policy exists): an ! glyph in `color.verdict.review` after the value, with the dotted-underline definition "CMC and Coingecko 1.20% apart". The value shown is the CMC reading in Cut 2 and the policy's price source in Cut 3; the mark never replaces the value.

### Attribution row

The Coingecko attribution, taken from `docs/listings/coingecko-attribution.md` (task G-CG1) and from `MarketData.attribution` at run time. Two forms; one per section, placed directly under the data it credits, never on a figure from another provider.

| Form | Content | Link | Where |
|---|---|---|---|
| Line | "Powered by Coingecko API" | `https://www.coingecko.com/en/api/` | S17, S23, C1, and any section in S18, S24 or C3 that shows a Coingecko reading |
| Logo | "Data powered by" then the Coingecko logo from the Brand Kit, unaltered | logo links to `https://www.coingecko.com/en/api` | S16, where Coingecko prices or pool data are shown as data |

- Text in `type.caption`, `color.text.secondary`; the link is underlined, never only coloured; hit area `layout.touchTarget`. The ↗ glyph follows the text.
- The logo file is the Brand Kit SVG, committed by MKT-01 or WEB-17 (a change request below); it is never redrawn, recoloured or set in a font. Logo height 16 px.
- No wording beyond the line: nothing that suggests partnership or endorsement.

### Rule row (policy)

- One row per `PolicyEvaluation`: rule name (`type.label`), then two cells, the current value ("8.0 months") and the limit ("min 6 months"), the state glyph (✓ or ×), and the tag "Policy" (`color.machine`) or "On-chain" (ink outline) by `onChain`.
- A breach row takes a `color.verdict.stop` leading edge (`stroke.stripEdge`) and the word "Breach".

### Check row (intelligence)

- One row per `Finding`: glyph and verdict colour, title (`type.label`, 1 line), the one number that decided it in `type.figure` on the trailing edge ("−1.9%"), under it the reading chips of its inputs. Opening a row shows the inputs table (S18).

### Tranche bar

- A horizontal bar split into equal segments, one per tranche, in `color.machine.base` hatched; the count beside it in `type.monoSmall` ("3 tranches"). Used in S24 and C4.

## Cards (C1 to C4)

Shared by the four ChatGPT cards; each card file adds its own content.

- **Template**: one self-contained HTML file per card (`CARD_TEMPLATES`), rendering the tool's `structuredContent` with text-only DOM writes. No outside request: fonts (Archivo and Martian Mono WOFF2) and the mark are inlined. Size at most `CARD_MAX_BYTES` (300,000 bytes): fonts at most 155,000 bytes inlined, everything else at most 100,000 bytes.
- **Width**: fluid from 360 to 760 px, body capped at `layout.cardMaxWidth` **new**; padding `layout.cardPadding`; one column below 560 px, two columns from 560 px where the card file says so.
- **Frame**: `color.surface.raised`, 1 px `color.line.subtle`, `radius.md`. Head row: the mark (16 px) and "OpenSquadron" in `type.label`, then the squadron name, and on the trailing edge the time "14:02" with the reading age of the oldest value ("12 s"). No shadow: the host owns elevation.
- **Theme**: the card follows the host's light or dark setting with the token palettes; no theme control.
- **Foot**: one row, at most two items: the card's action, and the attribution row (line form) when the card shows Coingecko data. Order: attribution first, action on the trailing edge.
- **Height**: the card reports its content height to the host; nothing inside scrolls except the actions list of C2 and C4 past 6 rows.
- **Money and words**: the number formats of `../cut1/README.md`; the wording table for decoded actions; verdict chips and rule rows as in this file.
- **No signing in a card** except C4's press and hold, which delivers the single-use confirm code; the code is never shown.

## Numbers added

- Basis points are shown as percent with 2 decimals: 50 bps reads "0.50%". Spread and gaps carry a direction word or glyph: "1.9% under", "0.04% apart".
- Months: one decimal, "8.0 months"; below 1 month, days are not used, it reads "0.6 months".
- Market cap and volume in the market strip and S16 use the short form "$2.41T", "$812.4M", with the full value in the dotted-underline definition. Money a person signs over, and every vault value, is never shortened.
- Fear and greed: the integer and its band word, "62 Greed".
- Hashes (policy, inputs): first 8 and last 4 hex characters in `type.mono`, "9f2c41ab…7e10", with copy.

## Motion added

| Change | Animation | Duration | Easing role | Reason |
|---|---|---|---|---|
| Verdict chip changes after a re-run | chip swaps in place; the new chip's wash appears and fades | `motion.highlightMs` | `motion.ease.out` | state change, no movement |
| Check row expands to its inputs | height grows, content fades in 40 ms after | `motion.normalMs`, fade `motion.fastMs` | `motion.ease.out` | spatial continuity |
| Tolerance segment change | thumb slides between segments | `motion.fastMs` | `motion.ease.inOut` | movement between two resting places |
| Market strip values update | none, then change tint | `motion.highlightMs` | `motion.ease.out` | data being read never moves |
| Run log entry arrives | none; the new row is present on next render | none | none | a log is read, not watched |
| Card (C1 to C4) first render | none | none | none | the host animates the card in |

## Token roles added (change requests to D-01)

Roles marked **new** in these files. Values come from the look; D-01 sets them.

- `icon.refresh`, `icon.out`: two icons for the glyph set (outline, `stroke.icon`).
- `layout.drawerWidth` **new**: desktop width of the S17 drawer (the look's dock width, about 420 px).
- `layout.cardMaxWidth` **new**: maximum width of a ChatGPT card body (760 px).
- `motion.highlightMs`, `motion.ease.out`, `motion.ease.inOut`, `motion.sheetMs`, `motion.exitMs`: already requested by D-02; repeated so the list is whole.

## Change requests from this task

- **D-01** (`packages/ui-tokens/tokens.json`, frozen): the roles above.
- **D-03** (`packages/ui-web`): the verdict chip, reading chip with the "old" form, spread mark, attribution row (both forms), rule row, check row and tranche bar; the glyph set with its accessible names.
- **MKT-01 or WEB-17**: commit the Coingecko logo SVG from the Brand Kit, unaltered, with its source URL and read time beside it; the logo form of S16 needs it.
- **Contracts owner** (`packages/contracts`, frozen): a `Briefing` type for S25 (sections: NAV, changes, breaches, pending, agent actions, each with links) and a paired-client list type for S27 (client name, scope, paired at, last call). Until they exist, S25 reads the latest `AgentRunRecord` with trigger `schedule` plus `SquadronOverview`, and S27 lists `OAuthClientRegistration` entries.
- **Shell owner** (WEB-01, A-01, I-01): the rail, More sheet, Android tab and iOS tab additions above.
- **D-02** (`docs/design/screens/cut1/`): when S16 ships, S05's first "Needs you" strip target moves to ≤ 0.34 (desktop right column), ≤ 0.58 (web 390) and ≤ 0.62 (Android 360) of window height; S10's panel list gains the intelligence panel (S18 file) and the "Why" panel (S24 file).

## Open decisions (whole set)

1. **Provider spelling.** The G-CG1 file writes "Coingecko" (as read from the guide); the plan writes "CoinGecko". Options: follow the file everywhere; follow the plan's casing. Recommendation: follow the file everywhere (chips, rows, attribution) so one term is used per thing, and let L-04c's check of the live guide change the file, after which every string follows it.
2. **Name of S27.** Options: "AI apps"; "Connected apps"; "MCP setup". Recommendation: "AI apps": two short words a weak reader knows, no implementation term, and no clash with the wallet's "connected".
3. **Android fifth tab.** Options: an Agents tab (plan: "Android gains the Agents tab"); Agents inside Home. Recommendation: the tab, as the plan says; five tabs fit 360 dp at `type.tabLabel`.
