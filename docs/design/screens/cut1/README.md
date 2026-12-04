# Cut 1 screen specs

One file per screen for Cut 1: desktop web at 1280 px, web at 390 px, and Android. Builders read the screen file and this page; reviewers read the "Reviewer handoff" section of each screen file. `docs/design/reference.html` renders S05, S09, S10, S11, S19 and S20 at both web widths in the chosen look.

| Id | File | Web desktop | Web 390 | Android | Builder tasks |
|---|---|---|---|---|---|
| S01 | [S01-connect.md](S01-connect.md) | yes | yes | yes | WEB-03, A-07 |
| S02 | [S02-settings.md](S02-settings.md) | yes | yes | yes | WEB-03, A-07 |
| S03 | [S03-squadrons.md](S03-squadrons.md) | yes | yes | yes | WEB-03, A-07 |
| S04 | [S04-create-squadron.md](S04-create-squadron.md) | yes | yes | no | WEB-20a |
| S05 | [S05-overview.md](S05-overview.md) | yes | yes | yes (Home) | WEB-04, A-08 |
| S06 | [S06-assets.md](S06-assets.md) | yes | yes | yes | WEB-05, A-08 |
| S07 | [S07-send.md](S07-send.md) | yes | yes | P1, adaptation listed | WEB-08 |
| S09 | [S09-proposals.md](S09-proposals.md) | yes | yes | yes | WEB-06, A-09 |
| S10 | [S10-proposal-detail.md](S10-proposal-detail.md) | yes | yes | yes | WEB-06, A-09 |
| S11 | [S11-sign-sheet.md](S11-sign-sheet.md) | yes | yes | yes | WEB-06, A-09, A-10 |
| S12 | [S12-members.md](S12-members.md) | read | read | read | WEB-12, A-11 |
| S13 | [S13-health.md](S13-health.md) | yes | yes | read | WEB-12, A-11 |
| S19 | [S19-positions.md](S19-positions.md) | yes | yes | read | WEB-10, A-11 |
| S20 | [S20-hedge-planner.md](S20-hedge-planner.md) | yes | yes | no | WEB-09 |
| S21 | [S21-risk.md](S21-risk.md) | yes | yes | read | WEB-11, A-11 |
| S26 | [S26-notifications.md](S26-notifications.md) | yes | yes | yes | WEB-03, A-07 |

## How a screen file reads

Every screen file has the same sections, in this order:

1. **Design intent**: five lines. What the person came for, what they see first, the one primary action, what must never happen, how it should feel.
2. **Numeric targets**: a table with one row per measurable target. Positions are fractions of the window height (or width) with the frame named; sizes and gaps name a token role. Every screen is new, so there is no "current" column: the first build's render is the baseline, and for the six screens in `reference.html` the reference render at the same size is the "old" side of the old-versus-new pair.
3. **Must not change**: what this screen shares with the shell and with other screens.
4. **Layout structure**: desktop 1280, web 390, Android. Each element names its anchor and what gives way on a short window.
5. **Type roles**: every text on the screen, its role, the number of lines allowed and its figures.
6. **Data**: the contract types each part reads (`@opensquadron/contracts`). Builders import them; specs never redefine them.
7. **States to render**.
8. **Motion**.
9. **On-screen words**: every string, in sentence case, in the product's voice. A builder adds no word that is not here; a missing word is a change request to this file.
10. **Test ids** used by Playwright and Roborazzi.
11. **Renders**: exact file names.
12. **Open decisions**: at most three, each with a recommendation.
13. **Reviewer handoff**: what to pass to the reviewer unchanged.

## Frames

| Frame | Size | Used for |
|---|---|---|
| Desktop web | 1280 × 800 CSS px | every web spec; the rail layout starts at 900 px |
| Web phone | 390 × 844 CSS px | every web spec; reflow is also checked at 320 px |
| Android | 360 × 800 dp (smallest supported) and 412 × 915 dp | every Android spec |
| Seeker | unchecked: its window size in dp is not measured yet; A-07 records it from a device still and adds it as a third Android frame | Android renders |

Between 900 and 1180 px the web layout keeps the rail and drops to one content column (the reference entry's rule). Below 900 px the phone layout applies.

## Look

The look is the reference entry "topaz" (bake-off round 2): warm chart paper, ink, hairline rulers, every proposal set as a flight strip read top to bottom before signing. The mark is four darts in a diamond; the same dart is the signer glyph, so a proposal's approvals read as a formation filling toward the threshold.

Colour follows cockpit rules and nothing else:

- ink is you and on-chain fact;
- blue is your turn (your pending vote, focus, the hold fill);
- magenta is the machine (an agent member, a planner target) and never signs;
- green is cleared (passed, filled, executed);
- amber means look twice;
- red means stop.

Type is a width-variable sans for words and figures and a monospace for anything a machine can verify: addresses, program ids, signatures, raw amounts, slots, ages.

## Token roles

Specs name roles, never values. D-01 owns the values in `packages/ui-tokens/tokens.json`. Roles marked **new** are not in the token file today; they are change requests to D-01 (listed again at the end of this page).

### Colour

| Role | Meaning | Reference entry name |
|---|---|---|
| `color.surface.base` | page | paper |
| `color.surface.sunken` **new** | side rail, segmented-control track, neutral state block | paper-2 |
| `color.surface.raised` | card, strip, input, table | sheet |
| `color.surface.inset` | gauge track, raw data well | well |
| `color.surface.overlay` | app bar, tab bar, dock, sheet (translucent) | glass |
| `color.line.subtle` | hairline between rows and around cards | rule |
| `color.line.strong` | control border, table head rule, waiting edge of a strip | rule-2 |
| `color.line.tick` **new** | ruler ticks in section headers and scales | tick |
| `color.text.primary` | values, titles, ink | ink |
| `color.text.secondary` | labels, sentences under titles | ink-2 |
| `color.text.muted` | ages, axis labels, secondary mono | ink-3 |
| `color.text.inverse` | text on ink and on filled buttons | on-ink |
| `color.you.base` **new** | your turn: your pending vote, focus ring, hold fill, badge | you |
| `color.you.wash` **new** | background of a "you" tag or avatar | you-wash |
| `color.machine.base` **new** | agent member, planner target marker | mach |
| `color.machine.wash` **new** | background of an agent tag, planner head | mach-wash |
| `color.verdict.pass` | cleared: check passed, filled, executed, threshold met | ok |
| `color.verdict.passWash` **new** | background of a pass tag or verdict bar | ok-wash |
| `color.verdict.review` | look twice | warn |
| `color.verdict.reviewWash` **new** | background of a review tag or verdict bar | warn-wash |
| `color.verdict.stop` | stop: rejected, flagged, failed, danger | stop |
| `color.verdict.stopWash` **new** | background of a stop tag or verdict bar | stop-wash |
| `color.pnl.up`, `color.pnl.down` | signed money change; always paired with a + or − sign | ok, stop |
| `color.focus` | keyboard focus ring (equals `color.you.base` in this look) | you |

Every role exists in a day and a night palette. Text pairs meet 4.5:1 and meaning-carrying marks 3:1 against the surface they sit on, in both palettes (D-01 lists the ratios in the design profile).

### Type

| Role | Use | Figures |
|---|---|---|
| `type.display` | the one hero figure of a screen (NAV on S05, short notional on S20) | tabular, cents set at half size in `color.text.muted` |
| `type.title` | page title, proposal title | proportional |
| `type.figure` | metric values in a metric row | tabular |
| `type.heading` | card and strip titles | proportional |
| `type.placard` | uppercase condensed labels: section headers, column heads, vault names | none |
| `type.body` | sentences, row names, control text | tabular where a number appears |
| `type.label` | buttons, tabs, field labels | tabular |
| `type.caption` | second line of a row, notes | tabular |
| `type.mono` | addresses, signatures, program ids, raw amounts, slots | tabular by nature |
| `type.monoSmall` | ages on chips, countdowns, axis labels, the formation count | tabular by nature |

Families: `font.family.sans` and `font.family.mono`. Weights: `font.weight.*`. Line heights: `font.lineHeight.tight` for headings and figures, `font.lineHeight.normal` for body. Every number that can change uses `font.numeric`.

### Space, size, radius, elevation, motion

| Role | Use |
|---|---|
| `space.1` to `space.7` | every gap and padding; gap between groups is at least twice the gap inside a group |
| `layout.gutter` **new** | page side padding on phones (web 390 and Android) |
| `layout.gutterWide` **new** | page side padding on desktop |
| `layout.sideWidth` **new** | desktop side rail width |
| `layout.topbarHeight` **new** | desktop top bar height |
| `layout.appbarHeight` **new** | phone app bar height (web 390; Android uses the Material top app bar height) |
| `layout.tabbarHeight` **new** | phone tab bar height, before the bottom inset |
| `layout.contentMax` **new** | maximum width of the desktop content column |
| `layout.readingMax` **new** | maximum width of a detail column (S10, S11 desktop panel) |
| `layout.controlHeight` **new** | height of a primary button and of the hold button |
| `layout.controlHeightSmall` **new** | height of a secondary inline button |
| `layout.touchTarget` | minimum hit area: 48 dp Android, 44 px touch web |
| `layout.stripEdge` **new** | width of the coloured leading edge of a flight strip |
| `radius.sm` | strip, button, tag square corners |
| `radius.md` | card, dock, segmented control |
| `radius.lg` | sheet top corners, dialog |
| `radius.pill` | tags, chips, badges |
| `elevation.card` **new** | resting card shadow (day); a 1 px ring at night |
| `elevation.lift` **new** | hover lift, dock, sheet, toast |
| `motion.fastMs` | press feedback, colour change, hold release |
| `motion.normalMs` | small enter and exit, tag swap, dart pop |
| `motion.sheetMs` **new** | sheet and pushed-screen enter |
| `motion.exitMs` **new** | sheet and pushed-screen exit (shorter than enter) |
| `motion.highlightMs` **new** | value-change tint fade |
| `motion.holdToConfirmMs` | hold-to-confirm duration for a normal signature |
| `motion.holdToConfirmLongMs` **new** | hold duration after an acknowledgement (flagged proposal, reject) |
| `motion.ease.out` **new** | the one ease-out curve for enters, presses and fades |
| `motion.ease.inOut` **new** | on-screen movement between two resting places |

## Shell

### Desktop (900 px and wider)

- **Side rail**, `layout.sideWidth`, fixed, `color.surface.sunken`, a `color.line.subtle` hairline on its right edge. Top to bottom: mark and word mark; squadron switcher (tile with initials, squadron name, "2 of 2" and network on a second row, up-down chevron; opens S03); navigation; footer with the slot line, the day and night switch, and the connected key (label and short key in `type.mono`).
- **Navigation**, three placard groups:
  - "Treasury": Overview, Assets, Proposals (badge with the count that needs you).
  - "Hedging": Positions, Hedge planner, Risk.
  - "Squadron": Members, Health.
  - Below the groups: Settings, Proof.
- **Top bar**, `layout.topbarHeight`, sticky, `color.surface.overlay`: breadcrumb on the left (squadron name, then screen name in `color.text.primary`); on the right the SOL price chip with source and age, and the network chip with a live dot and slot.
- **Content**, padding `layout.gutterWide`, maximum width `layout.contentMax`.

### Web at 390 px

- **App bar**, `layout.appbarHeight`, sticky, translucent `color.surface.overlay`, hairline only after the page scrolls 4 px: mark, squadron name with "Mainnet" and "2 of 2" on a second row (tap opens S03), day and night switch.
- **Tab bar**, `layout.tabbarHeight` plus the bottom inset, five tabs: Overview, Assets, Proposals (badge), Risk, More. "More" opens a sheet listing Positions, Hedge planner, Members, Health, Squadrons, Settings, Notifications, Proof.
- A pushed screen (S10, S07, S20 result) replaces the app bar with a back bar (back arrow, title in `type.mono` for a proposal index) and hides the tab bar.
- Content padding `layout.gutter`; bottom padding clears the tab bar and the bottom inset.

### Android

- Edge to edge. Top app bar: squadron name and "2 of 2" (tap opens S03), overflow menu with Members, Health, Squadrons, Settings, Notifications.
- Bottom navigation, four tabs: Home, Assets, Proposals, Risk; Proposals carries the count badge. Positions opens from Home and from Risk.
- System back and predictive back on every pushed screen. Sheets are modal bottom sheets.
- Hit targets at least `layout.touchTarget` (48 dp).

## Shared components

These are built once (web in `packages/ui-web`, task D-03; Android in the app's kit) and every screen uses them.

### Flight strip (a proposal row)

- A card with a coloured leading edge (6 px wide in the entry; role `layout.stripEdge` **new**), body padding `space.3`.
- Edge colour by state: needs your vote `color.you.base`; flagged `color.verdict.stop`; approved and ready to run `color.verdict.pass`; waiting on others `color.line.strong`; executed: dashed `color.verdict.pass`; rejected or cancelled: dashed `color.text.muted`. Finished strips lose their card fill and shadow.
- Row 1: index "#3" in `type.mono`, kind placard ("Hedge", "Send", "Settings change"), vault placard ("Vault 0"), proposer when it is an agent, age right-aligned in `type.monoSmall`. Items are separated by space (`space.2`), never by a dot.
- Row 2: title from the wording table, `type.heading`, at most 2 lines.
- Row 3 (foot, above a dashed hairline): amount, check chips (at most 3), and on the trailing edge either the formation glyph with "1 of 2", the time-lock countdown chip, or the final status.

### Formation glyph (approvals)

- One dart per member with the Vote permission. Filled ink: approved. Outlined `color.you.base`: your vote is pending. Filled `color.verdict.stop`: rejected. Outlined `color.line.strong`: not yet.
- A short vertical gate line sits after the threshold-th dart. When approvals meet the threshold the filled darts turn `color.verdict.pass`.
- Count beside it in `type.monoSmall`: "1 of 2" (approvals of the threshold) or "1 rejected".

### Tags and chips (fixed text)

| Tag | Colour role | When |
|---|---|---|
| On-chain | ink outline | a setting the Squads program enforces |
| Policy | `color.machine` | an advisory rule (Cut 3; listed so the pair is fixed) |
| Simulated as vault | pass | pre-approval simulation of the inner transaction, as the vault, confirmed |
| Not simulated | review | no pre-approval simulation result |
| Contradicted | stop | the simulation contradicts the decoded result |
| Request simulated | pass | keeper venue: the open or close request simulated |
| Fill by keeper | ink outline | keeper venue: the position exists only after the keeper fills |
| Execute check passed | pass | execute simulation passed; gates the execute button |
| Execute check failed | stop | execute simulation failed; nothing can be signed |
| Experimental | review | Percolator rows and panels |
| Stale | muted outline | the proposal is below the stale index |
| Agent | `color.machine` | proposer or member is an agent key |

The plan writes the keeper line as one tag joined by a separator dot. Owner rule: no separator dots, so it is two tags side by side, "Request simulated" then "Fill by keeper".

- **Source chip**: provider and age, "Pyth 4 s", `type.monoSmall`, `color.text.muted`; turns `color.verdict.review` with the word "old" after the reading's freshness limit ("Pyth 2 min old").
- **Countdown chip**: "Unlocks in 0:42", then "Ready to execute". Ticks once a second; digits tabular so the chip never changes width.
- **Settlement chip** (`Settlement.state`): pending "Waiting for keeper", filled "Filled", refundPending "Refund pending", refunded "Refunded", failed "Failed". Pass colour only for "Filled".

### Hold-to-confirm

- A filled button, `layout.controlHeight`, label "Hold to approve" (or "Hold to reject", "Hold to execute", "Hold to cancel"). The visible label names the verb; the accessible name adds the object: "Hold to approve proposal 3".
- Press-down: in the same frame the fill starts from the leading edge in `color.you.base` (in `color.text.primary` on a danger button) and the label becomes "Keep holding". The fill runs linearly over `motion.holdToConfirmMs` (`motion.holdToConfirmLongMs` after an acknowledgement and for reject).
- Release early: the fill returns from where it is to empty over `motion.fastMs` and the label returns.
- Complete: one haptic tick (Android `CONFIRM`, web `vibrate` where the browser has it), the button turns `color.verdict.pass` with "Opening wallet", and the wallet hand-off starts (S11).
- Keyboard: Space or Enter held; the same fill. Pointer leaving the button cancels.
- Never a confirm dialog on top of a hold.

### Acknowledgement gate

- Above the hold button: a checkbox row with a `color.verdict.stop` box and one line, "I read the warning above". Until it is checked the hold button is disabled (40% opacity, no press feedback) and its label reads "Hold to approve anyway".
- Endpoint mismatch and a failed execute check are not acknowledgeable: the hold button is replaced by a neutral block in `color.surface.sunken` with one line ("Endpoints disagree. Nothing to sign." or "Execute check failed. Nothing to sign.").

### Numbers, keys, time

- Money is an exact decimal string from the contracts, formatted, never rounded beyond its display rule and never truncated: "$319.53", "−$1.20" (true minus), "+$0.42". USD has 2 decimals; at `type.display` the cents are set at half size.
- Token amounts carry their unit: "1.9976 SOL", "59.84 USDC". SOL shows 4 decimals, USDC 2, others their mint decimals up to 6.
- Percentages: "50.1%"; signed changes "+2.4%", "−0.8%". Leverage: "2.99x".
- Keys and signatures: short form "5Fq2…Wd8K" (4 and 4) in `type.mono` with a copy button; the full value on a detail line, wrapping anywhere, with copy.
- Ages: "4 s", "3 min", "2 h". Clock times: 24-hour "14:02" with the date when not today ("3 Dec 14:02").
- Units are never split from their numbers across a line break.

### Loading, empty, error

- **First paint**: the shell and the screen skeleton within 100 ms of navigation. Skeletons are generated from the real components with stand-in rows; they keep each row's height, so nothing moves when data arrives.
- **Cached first**: a screen with a cached snapshot shows it at once, with the source chip showing its age, then replaces values in place.
- **Value change**: no movement; the digits take `color.pnl.up` or `color.pnl.down` with a soft wash that fades over `motion.highlightMs`; the value is readable throughout.
- **Empty**: one line saying what appears here, one line on how it fills, one action.
- **Error**: next to where it happened, says what happened and the fix, with "Try again". Never a modal.
- **Optimistic vote**: after the wallet signs, your dart fills at once with a pending ring; when the signature confirms the ring goes; on failure the dart empties, the strip keeps its place and shows "Not sent" with "Try again".

## Motion (all screens)

| Change | Animation | Duration | Easing role | Reason |
|---|---|---|---|---|
| Press on any control | scale to 0.96 or a pressed fill step | `motion.fastMs` | `motion.ease.out` | feedback in the first frame |
| Tab or rail navigation | none | none | none | repeated many times a day |
| Push to a detail on phones | opacity leads by 40 ms, then a 12 px slide | `motion.sheetMs`, exit `motion.exitMs` | `motion.ease.out` | spatial continuity |
| Sheet open and close | opacity leads, then rise from the bottom edge; desktop dialog scales from 0.96 | `motion.sheetMs`, exit `motion.exitMs` | `motion.ease.out` | spatial continuity; the finger can grab it mid-flight |
| Data value update | none, then change tint | tint fades over `motion.highlightMs` | `motion.ease.out` | data being read never moves |
| New approval dart | dart rises 8 px and fades in | `motion.normalMs` | `motion.ease.out` | state change |
| Countdown tick | digits change in place | none | none | tabular digits, no movement |
| Theme switch | none | instant | none | a cross-fade makes the switch feel slow |
| First render | none | none | none | nothing animates into its default state |

Reduce motion: slides and scales become cross-fades of the same duration; the hold fill still runs (it is the signal, not decoration).

## Screen ids and test ids

Each screen root carries `data-testid="sNN"` on web and `Modifier.testTag("sNN")` on Android. Element ids are `sNN-<name>`, listed in each screen file. The same ids exist at both widths.

## Renders

File name: `<id>-<frame>-<theme>-<state>.png`, frames `1280`, `390`, `a360`, `a412`; themes `day`, `night`; for example `S05-390-night-loading.png`. Every screen renders: default in both themes at every frame it ships on; 320 px reflow (web) and font scale 1.3 (2.0 on S10 and S11); and the states its file lists. Old-versus-new pairs: for S05, S09, S10, S11, S19 and S20 the reference render of the same frame is the old side (`ref-<id>-<frame>-<theme>.png`), and one contact sheet per screen combines the pairs (`<id>-pairs.png`).

## Open decisions (whole set)

1. **Home or Overview.** The plan names S05 "Overview" on web and "Home" on Android. Options: keep both; use one word on both apps. Recommendation: keep both. They are separate apps, the plan's tasks and folders already use these names, and inside each app the word is used once and consistently.
2. **Keeper tag text.** The plan's fixed tag is one string with a separator dot. Options: two tags "Request simulated" and "Fill by keeper"; one tag "Request simulated, fill by keeper". Recommendation: two tags, which follow the no-dot rule and let "Fill by keeper" stay neutral while "Request simulated" carries the pass colour.
3. **Sign sheet on desktop.** Options: a centred dialog; a panel anchored to the right of the proposal detail. Recommendation: centred dialog of `layout.readingMax` width, so the hold button sits in the same place for every signature on desktop.

## Change requests from this task

- **D-01** (`packages/ui-tokens/tokens.json`, frozen; through a contract change request): add the roles marked **new** above; set `color.verdict.pass` to the cleared green of this look (the file holds a neutral grey today); retire `color.signal.*` as the accent in favour of `color.you.*`; add a day and a night palette.
- **D-01** (`docs/design/profile/**`): list the contrast ratio of every text pair above in both palettes.
- **D-03** (`packages/ui-web`): the shared components above, with the tag texts exactly as listed.
