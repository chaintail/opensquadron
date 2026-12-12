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

- Routes: `/s/:multisig/proposals` (S09) and `/s/:multisig/proposals/:index` (S10; desktop shows it beside the list). The tab is the `tab` search parameter (`needs`, `active`, `history`).
- Dock hand-off to S11: the dock's verbs navigate to `/s/:multisig/proposals/:index/sign/:action`, with `action` one of `approve`, `reject`, `approve-anyway`, `approve-execute`, `execute`, `cancel`, `repropose` (`signHref` in `model.ts`).
- Detail panels: S10 renders every folder under `src/panels/` in `DETAIL_PANEL_ORDER` through the shell's `DetailPanels`, passing `DetailPanelInput`; this feature names no panel.
