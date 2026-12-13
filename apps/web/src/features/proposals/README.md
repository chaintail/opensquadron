# Proposals (S09 list, S10 detail)

Specs: `docs/design/screens/cut1/S09-proposals.md`, `S10-proposal-detail.md`. Look: `docs/design/reference.html`.

## Design intent

- A signer opens this screen to clear their queue: one card per proposal, with “Needs you” beside the approval count when a decision is due; the detail reads the decoded proposal top to bottom before the dock offers a verb.
- First seen: "Needs you" and its first strip (desktop: that strip already open beside the list); on S10 the title as a sentence, the amount, the approvals, then the simulation verdict.
- One primary action: opening a strip on S09; the dock's one filled verb on S10, which hands off to the sign sheet (S11). The list never signs.
- Never: a strip or dock that claims more than the proposal account says, a flag below the dock, a verb over an endpoint mismatch or a failed execute check.
- Feel: a strip board, still while read; nothing moves when data arrives.

## Numeric targets (checked by `tests/proposals.spec.ts`)

| Element | Property | 1280 × 800 | 390 × 844 | Tolerance | Role |
| --- | --- | --- | --- | --- | --- |
| S09 tabs | top edge / window height | ≤ 0.24 | ≤ 0.18 | 0.01 | `type.label` |
| S09 first strip | top edge / window height | ≤ 0.32 | ≤ 0.24 | 0.01 | `space.5` under the tabs |
| S09 list column | width | 360 to 440 px | full width less 2 × `layout.gutter` | 2 px | `layout.queueMin`, `layout.queueMax` |
| S09 detail column | width | ≤ `layout.readingMax` | pushed screen | 2 px | gap `space.6` |
| Strip | height, one-line title | ≥ 44 px | ≥ 44 px | 0 | `layout.touchTarget` |
| Gap between cards | | `space.3` | `space.3` | 0 | |
| S10 title | top edge / window height | ≤ 0.38 | ≤ 0.16 | 0.01 | `type.title` |
| S10 verdict bar | top edge / window height | ≤ 0.62 | ≤ 0.48 | 0.01 | `space.4` above |
| S10 dock buttons | height, gap | `layout.controlHeight`, `space.2` | same | 0 | |
| S10 dock | filled buttons | 1 | 1 | none | |
| Page | horizontal scroll at 320 px | none | none | 0 | |

## Interfaces

- `/s/:multisig/proposals` opens the inbox. `/s/:multisig/proposals/:index` opens the detail alongside the list on desktop. The URL accepts allowlisted `tab`, `stage`, `vault` and `kind` filters. Search uses loaded data in memory, scoped to the current identity, network and squadron. It is discarded on reload or leaving the inbox. For a known proposal outside the visible results, enter its number, `#N` or `proposal #N` and choose **Open proposal**. The app checks the exact detail separately, preserving filters and the loaded inbox on return.
- Signing opens `/s/:multisig/proposals/:index/sign/:action` for `approve`, `reject`, `approve-and-execute`, `execute` or `cancel`. A new swap starts a new proposal with the same vault and mint pair. It leaves the old proposal open.
- Batches only offer **Reject** while active and **Vote to cancel** while approved. The Open tab includes them. The regular approval and execution dock stays unavailable. The route carries the proposal number and vote, never an item number. A missing child hides that page and its progress while a verified batch can still open the separate voting review.
- Rejecting replaces an earlier approval while a batch is still active. A settings change can close an active vote. An approved batch can still execute or be cancelled after a settings change. Cancellation only stops future items and never reverses completed ones.
- **Prepare record** checks both providers and the visible group of up to five items. A private text preview distinguishes the batch execution counter from the specific instructions checked. Execution alone cannot prove a recipient’s balance change. Download checks the network and group again, preserving the original observation time and file contents if they still match. Review changed items before preparing another record. Keep the file private because it contains account addresses.
- The countdown checks the current squadron lock against the proposal's reported unlock time. The signing flow verifies the chain clock independently. A stale approved vault proposal survives settings changes. A stale settings proposal cannot execute.
- A cancellation vote requires current Vote permission. Squads drops former members' votes when processing the next vote, then compares the retained votes with the current threshold. A partial vote never pauses execution.
- Detail panels: S10 renders every folder under `src/panels/` in `DETAIL_PANEL_ORDER` through the shell's `DetailPanels`, passing `DetailPanelInput`; this feature names no panel.
