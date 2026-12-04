# S18 Intelligence detail, and the intelligence panel of S10

Apps: web desktop and web 390 (P0, Cut 2); Android read (A-16); iOS read (when the iOS detail ships with Cut 3). Builders: WEB-16 (`apps/web/src/panels/intel/` for the panel, `apps/web/src/features/intel/` for S18 and the tolerance field), A-16 (`panel/intel/`, `feature/intel/`).

## Design intent

1. Before signing, a signer learns whether two independent price sources and the non-market checks agree with what the proposal allows.
2. First, in S10: the panel's verdict chip and the one number that decided it ("1.9% under market"); then one row per check. S18 shows every input of every check with its source and age.
3. The primary action in the panel is none (the S10 dock keeps it); in S18 it is "Run again". A member can change the tolerance.
4. Never let a Stop verdict reach hold-to-confirm without the acknowledgement gate, and never show a check result without the inputs that produced it.
5. It should read like a preflight checklist: each item ticked or flagged, the reading beside it, the tolerance printed at the top.

## Numeric targets

### Panel in S10

| Element | Property | Desktop 1280 × 800 (detail column) | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Panel | position | after the venue panel, before "Why" (S10 order) | same | same | 0 | section header with ruler |
| Verdict row | content | verdict chip, deciding number, tolerance | same | same | none | verdict chip |
| Verdict row | lines | 1 | 2 (chip and number; then tolerance) | 2 | none | |
| Check rows shown | count before "All 12 checks" | market checks plus every non-pass check, at most 5 | same | same | none | check row |
| Check row | height | ≥ 48 px | ≥ 56 px | ≥ 56 dp | 2 | |
| Panel top edge on a Stop proposal | fraction of window height, after scrolling to it with one tap on the verdict bar | ≤ 0.20 | ≤ 0.20 | ≤ 0.20 | 0.01 | |
| Acknowledgement gate | anchor | above the dock (S10) | same | same | 0 | README gate |

### S18

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Container | kind | detail column replacing S10's, back to S10 | pushed screen | pushed screen | 0 | |
| Tolerance field | top edge, fraction of window height | ≤ 0.22 | ≤ 0.24 | ≤ 0.24 (read) | 0.01 | segmented control |
| Tolerance segments | values | 0.25%, 0.50%, 1.00%, 2.00%; each ≥ 44 px wide | same | value only | 0 | `layout.controlHeightSmall` |
| Check sections | order | Market, then Proposal, then Data | same | same | none | |
| Inputs table | columns | input, value, source, age | input and value; source chip under | same | none | |
| "Run again" | anchor | head, trailing | dock | absent (read) | 0 | `layout.controlHeight` |
| Filled buttons | count | 1 ("Run again") | 1 | 0 | none | |

## Must not change

- S10's panel order and its simulation verdict bar; the intelligence verdict never replaces the simulation bar (D-02 open decision 1).
- The acknowledgement gate and hold durations of README.
- Check titles and verdict words below; builders add none.

## Layout structure

### Panel in S10

1. Section header "Checks" with ruler and the reading chips of the two price sources on the trailing edge.
2. **Verdict row**: verdict chip, then the deciding number in `type.figure` ("1.9% under market"), then "Tolerance 0.50%" in `type.caption`. For a proposal with no market leg, the deciding number is the count: "11 of 12 passed".
3. **Check rows** (check row component): market rows first ("Minimum received", "Pool depth", "Price sources"), then every Review or Stop row. Each row: glyph, title, the number on the trailing edge, reading chips under the title.
4. "All 12 checks" text button → S18.
5. Attribution row, line form, when a Coingecko reading is used.

On a Stop verdict the S10 dock shows the gate "I read the warning above" and "Approve anyway"; the hold runs `motion.holdToConfirmLongMs`.

### S18 (desktop and web 390)

- Head: back to "#7", title "Checks for #7", verdict chip, "Run again" (filled), and "Ran 14:02:11" in `type.monoSmall`.
- **Tolerance** card: label "Price tolerance", segmented control "0.25%", "0.50%", "1.00%", "2.00%", and under it "Members can change this". Changing it opens S11 (a message signature by the member, the same flow as a policy change in S23) and re-runs the checks. Before Cut 3 the tolerance is the squadron's one policy field; with Cut 3 it is `Policy.maxExecutionDiscountBps` and the card links to S23 ("Policy").
- **Market** section: one block per market check. Block: glyph, title, verdict word, then the **inputs table**: rows such as "CMC price" "$130.00" "CMC" "8 s"; "Coingecko price" "$130.05" "Coingecko" "12 s"; "Minimum received" "127.53 USDC" "Proposal" "decoded"; "Gap" "1.9% under"; "Tolerance" "0.50%". The applied rule in one line of `type.caption`: "Stop above 0.50%".
- **Proposal** section: recipient, program, control change, share of treasury, repeat payment, agent settings change, simulation.
- **Data** section: data age, endpoints match.
- Attribution row, line form, at the foot of the Market section when a Coingecko reading is in it.

### Android (read)

The panel in S10 as above; "All 12 checks" pushes S18 read-only: the tolerance shows as a value ("Tolerance 0.50%") with no control, and there is no "Run again".

### iOS (read)

Same as Android inside the iOS shell ([ios.md](ios.md)); S18 is a pushed view in the Proposals stack.

## Checks and words

| Check (`Finding.check`) | Title | Pass words | Review words | Stop words | Deciding number |
|---|---|---|---|---|---|
| market reference (swap) | Minimum received | "0.1% under market" | "0.4% under market" (within 0.10% of tolerance) | "1.9% under market" | gap in percent |
| market reference (perp) | Limit price | "0.2% from market" | | "2.6% from market" | gap in percent |
| market pool depth | Pool depth | "Trade 0.003% of pool" | "Trade 2.4% of pool" | "Trade 12% of pool" | share of pool |
| market provider spread | Price sources | "CMC and Coingecko 0.04% apart" | "1.20% apart" | | spread in percent |
| `recipient.novelty` | Recipient | "Paid before" | "New recipient" | | |
| `program.unknown` | Programs | "All known" | | "Unknown program" | count |
| `authority.change` | Control | "No change" | "Settings change" | "Authority change" | |
| `treasury.share` | Share of treasury | "4% of NAV" | "31% of NAV" | | percent |
| `payment.duplicate` | Repeat payment | "No repeat" | "Same as #4" | | |
| `data.stale` | Data age | "All under 60 s" | "CMC 6 min old" | | oldest age |
| `simulation.verdict` | Simulation | "Simulated as vault" | "Not simulated" | "Contradicted" | |
| `agent.configProposal` | Agent settings change | "No" | | "Agent wants a settings change" | |
| `endpoint.mismatch` | Endpoints | "Match" | | "Disagree" | |

The market check ids are INT-02's; the builder maps them to these rows. An endpoint mismatch is never acknowledgeable (README).

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Checks" placard | `type.placard` | 1 | | |
| Deciding number | `type.figure` in verdict colour | 1 | tabular | |
| Tolerance caption | `type.caption` | 1 | tabular | |
| Check title | `type.label` | 1 | | |
| Check number | `type.body`, right-aligned | 1 | tabular | |
| S18 title | `type.title` | 2 | tabular | |
| Inputs table | input `type.body`, value `type.body` right-aligned, source and age `type.monoSmall` | 1 each | tabular | |
| Applied rule | `type.caption` | 1 | tabular | |
| Ran time | `type.monoSmall` | 1 | tabular | |

## Data

- `useIntel` → `Finding[]` (check, verdict, title, code, inputs, sources as `Reading<string>[]`); `worstVerdict` from contracts for the chip.
- `ProposalView` for the decoded minimum, `read: VerifiedRead` for endpoints.
- Tolerance: the squadron setting in Cut 2; `Policy.maxExecutionDiscountBps` in Cut 3 (`usePolicy`).

## States to render

Panel: Pass (the 0.1% swap), Stop (the 1.9% swap) with the gate unchecked and checked, Review (new recipient, large share), perp limit price inside tolerance, no market leg (transfer), endpoints disagree (dock block), loading (skeleton rows), a provider old. S18: default Stop, tolerance changed and re-run pending, re-run done with a changed verdict, read-only (Android), 320 px, font scale 1.3 and 2.0.

## Motion

Shared tables. After "Run again" the rows keep their places; each verdict chip that changed swaps in place with the change tint. Expanding a check row in S18 follows the README "Check row expands" line.

## On-screen words

- Panel: "Checks", "Pass", "Review", "Stop", "1.9% under market", "0.1% under market", "Tolerance 0.50%", "11 of 12 passed", "All 12 checks", "Powered by Coingecko API".
- Check titles and results: every string in the table above.
- S18: "Checks for #7", "Run again", "Ran 14:02:11", "Price tolerance", "0.25%", "0.50%", "1.00%", "2.00%", "Members can change this", "Policy", "Market", "Proposal", "Data", "Input", "Value", "Source", "Age", "CMC price", "Coingecko price", "Gap", "Tolerance", "decoded", "Stop above 0.50%", "Review above 2.00% of pool".
- Gate and dock (from S10): "I read the warning above", "Approve anyway".
- Errors: "Could not run the checks.", "Try again".

## Test ids

`s10-panel-intel`, `s10-intel-verdict`, `s10-intel-row-<check>`, `s10-intel-all`, `s10-intel-attribution`, `s18`, `s18-verdict`, `s18-run`, `s18-tolerance`, `s18-tolerance-25`, `s18-tolerance-50`, `s18-tolerance-100`, `s18-tolerance-200`, `s18-section-market`, `s18-check-<check>`, `s18-inputs-<check>`, `s18-attribution`.

## Renders

`S10-390-day-intel-pass.png`, `S10-390-day-intel-stop.png`, `S10-390-day-intel-stop-ack.png`, `S10-390-day-intel-review.png`, `S10-390-day-intel-transfer.png`, `S10-1280-day-intel-stop.png`, `S10-1280-night-intel-stop.png`, `S10-a360-day-intel-stop.png`, `S18-1280-day-default.png`, `S18-1280-night-default.png`, `S18-390-day-default.png`, `S18-390-night-default.png`, `S18-390-day-rerun.png`, `S18-a360-day-read.png`, `S18-i375-day-read.png`, `S18-320-day-default.png`, `S18-390-day-scale200.png`, and the pair `S10-390-day-intel-stop.png` against `S10-390-day-default.png` to show that nothing above the panel moved.

## Open decisions

1. **Rows in the panel.** Options: all 12 rows; market rows and every non-pass row (at most 5). Recommendation: at most 5, so the dock stays within one scroll of the verdict on a phone; the rest are one tap away.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles", "Checks and words" and "Renders" of this file unchanged.
