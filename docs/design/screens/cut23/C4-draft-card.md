# C4 Draft card

Surface: ChatGPT, inline card for `draft_transfer`, `draft_swap` and `draft_perp_order` (P1, Cut 3). Builder: MCP-03 (`packages/mcp/src/cards/`), template `ui://opensquadron/draft.html`. Shared card rules: README "Cards". The press and hold here is the only path to `submit_proposal`.

## Design intent

1. A person asks ChatGPT to pay, swap or hedge; the card shows the prepared proposal decoded, its checks, and lets the person submit it with a deliberate press and hold.
2. First: the title from the wording table and the verdict chip; then the decoded lines and the simulation tag; then the hold button.
3. The primary action is the hold button "Submit proposal". Submitting creates a proposal for the signers to vote on; it approves nothing.
4. Never submit on a tap, never show or log the confirm code, and never offer the hold after the draft expired.
5. It should read like a filled form slid across the desk for a countersignature: the words exact, the button heavy.

## Numeric targets

| Element | Property | c360 | c560 | c760 | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Title | top edge from the card top | ≤ 64 px | ≤ 64 px | ≤ 64 px | 2 | `type.heading` |
| Verdict row | position | under the title | same | same | 0 | verdict chip |
| Decoded lines | rows | all, at most 6 before "+3 more" | same | same | none | `type.body` |
| Simulation tag | position | under the decoded lines | same | same | 0 | tag |
| Hold button | size | full card width inside padding, `layout.controlHeight` | 320 px, trailing | 320 px, trailing | 2 | hold-to-confirm |
| Hold duration | normal | `motion.holdToConfirmMs` | same | same | 0 | |
| Hold duration | Stop verdict, after the gate | `motion.holdToConfirmLongMs` | same | same | 0 | |
| Expiry countdown | position | under the button, `type.monoSmall` | same | same | 0 | countdown chip |
| Card height | total | ≤ 520 px | ≤ 440 px | ≤ 380 px | 8 | |
| Filled buttons | count | 1 | 1 | 1 | none | |

## Must not change

- Hold-to-confirm and the acknowledgement gate of `../cut1/README.md`: same fill, same labels pattern, same release rule.
- Decoded wording from the wording table; verdict chip and check rows of README.
- `submitWith` decides the button: "agent" shows the hold; "wallet" shows a link and no hold.

## Layout structure

1. Head (README "Cards").
2. **Draft head**: placard "Draft", kind placard ("Send", "Swap", "Hedge"), "Vault 0".
3. **Title**: "Send 5.00 USDC to 7xKp…3Rm2".
4. **Verdict row**: verdict chip and the deciding finding ("New recipient"); up to 3 non-pass findings as check rows.
5. **Decoded lines** from the wording table, then the simulation tag ("Simulated as vault", "Not simulated", "Contradicted").
6. **Submit** block:
   - `submitWith: "agent"`: the hold button "Submit proposal"; under it "Proposed by Treasury agent" with the dart outline and "Signers vote next"; the expiry "Expires in 4:32".
   - Stop verdict: the gate "I read the warning above" above the button; until checked the button is disabled and reads "Submit proposal anyway".
   - Contradicted simulation: no hold; block "Simulation disagrees. Nothing to submit."
   - `submitWith: "wallet"` (no active agent member): no hold; "Open in OpenSquadron to propose" ↗, which opens the web app with the draft (`draftPath`), where the person proposes with their own wallet.
7. **Result** (after the hold): the button turns pass with "Submitted"; the row under it reads "Proposal #11" with "Open in OpenSquadron" ↗. Failure: "Not submitted" with the reason and "Draft again" (asks ChatGPT to redo the draft; the code is single-use).
8. **Foot**: attribution line when a finding or value uses Coingecko.

## Hold behaviour in the card

- Press-down: fill starts in the same frame from the leading edge in `color.you.base`; label "Keep holding".
- Release early: fill returns from where it is over `motion.fastMs`; nothing is sent.
- Complete: the card calls `submit_proposal` through the host with the confirm code it received in `_meta`; the label becomes "Submitting" until the result.
- Keyboard: Space or Enter held. Pointer leaving the button cancels.
- Expired draft (`expiresAt` passed): the button is replaced by "Draft expired" and "Draft again".

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| Placards | `type.placard` | 1 | | |
| Title | `type.heading` | 3 at c360 | tabular | keys short form |
| Verdict and findings | as C2 | 1 each | tabular | |
| Decoded lines | `type.body` | 2 each | tabular | |
| Simulation tag | `type.tag` | 1 | | |
| Hold label | `type.button` | 1 | | |
| Proposer and next step | `type.caption` | 1 | | |
| Expiry | `type.monoSmall` | 1 | tabular | |
| Result line | `type.label` | 1 | | |

## Data

`DraftCard`: `draftId`, `vaultIndex`, `request` (`DraftRequest`), `actions`, `verdict`, `findings`, `simulation` (`SimulationCheck`), `submitWith`, `link`, `expiresAt`, `observedAt`. The confirm code arrives in the tool result's `_meta` only; the card passes it back and never renders it. `SubmitProposalResult` for the result row.

## States to render

Transfer Review (new recipient) ready to hold, holding at 50%, submitted, not submitted, swap Stop with the gate unchecked and checked, perp order Pass, contradicted simulation, wallet path (no agent), expired, c360, c560, c760, host dark.

## Motion

The hold fill and its release as above; the result swaps in place with no movement. Nothing else moves (README "Card first render").

## On-screen words

"Draft", "Send", "Swap", "Hedge", "Vault 0", "Send 5.00 USDC to 7xKp…3Rm2", "Pass", "Review", "Stop", "New recipient", "Simulated as vault", "Not simulated", "Contradicted", "+3 more", "Submit proposal", "Submit proposal anyway", "Keep holding", "Submitting", "Submitted", "I read the warning above", "Proposed by Treasury agent", "Signers vote next", "Expires in 4:32", "Draft expired", "Draft again", "Simulation disagrees. Nothing to submit.", "Open in OpenSquadron to propose", "Proposal #11", "Open in OpenSquadron", "Not submitted", "Code already used.", "Agent is paused.", "Powered by Coingecko API".

## Test ids

`c4`, `c4-title`, `c4-verdict`, `c4-findings`, `c4-actions`, `c4-sim-tag`, `c4-ack`, `c4-hold`, `c4-expiry`, `c4-wallet-link`, `c4-result`, `c4-result-open`, `c4-redraft`, `c4-attribution`.

## Renders

`C4-c360-day-review.png`, `C4-c560-day-review.png`, `C4-c760-day-review.png`, `C4-c560-night-review.png`, `C4-c360-day-holding.png`, `C4-c360-day-submitted.png`, `C4-c360-day-failed.png`, `C4-c360-day-stop.png`, `C4-c360-day-stop-ack.png`, `C4-c360-day-contradicted.png`, `C4-c360-day-wallet.png`, `C4-c360-day-expired.png`.

## Open decisions

1. **Hold length in a card.** Options: the app's `motion.holdToConfirmMs`; a longer hold because the card sits inside a chat. Recommendation: the same duration as the apps, so the gesture is one learned motion everywhere; the Stop path already lengthens it.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
