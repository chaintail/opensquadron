# Why panel (S10)

Spec: `docs/design/screens/cut23/S24-agent-run.md`, section "Why" panel in S10. Registers by folder: `panel.tsx` is found by the panel host of S10; nothing outside this folder names it.

## Design intent

- A signer who sees an agent's proposal reads why it exists: the rule that fired, its numbers before and after, where each number was read, and the agent's own reason, in that order (facts before prose).
- First seen: the rule line ("Hedge band SOL 71.4%, max 50%") with its "Policy" tag. Panel at most 40% of window height on desktop and 50% at 390 px before "Full run".
- No action of its own. The one link, "Full run", opens S24 when that screen is in the build.
- Never: a number without its reading chip, the agent's reason in ink as if it were a fact, a panel for a proposal no agent made, an empty card.
- Feel: a log entry under the venue panel, still while read.

## Numeric targets (checked by `tests/why.spec.ts`)

| Element | Property | 1280 × 800 | 390 × 844 | Tolerance |
| --- | --- | --- | --- | --- |
| Panel | height / window height | ≤ 0.40 | ≤ 0.50 | 0.02 |
| Rule line | lines | 1 | ≤ 2 | none |
| Number rows | count | ≤ 4 | ≤ 4 | none |
| Reason | lines folded | 2 | 2 | none |
| Attribution link, More | hit height | ≥ 44 px | ≥ 44 px | 0 |
| Page | horizontal scroll at 320 px | none | none | 0 |

## Where the data comes from

- Run id: `runIdFromMemo(proposal.memo)`; no `agent:<runId>` memo, no panel.
- Run record: `DetailPanelInput.run` when the host hands one over, else `useAgentRun` in `data.ts`.
- `apps/web/src/data/api` does not carry `useAgentRun` yet (contracts: `AgenticDataHooks`). `data.ts` has its exact shape and reads through a reader mounted in `AgentRunReaderProvider`. With no reader mounted a panel for an agent proposal stays absent. When the hook lands, `data.ts` becomes one re-export and the provider is dropped.
- Reading age is shown as the agent read it (`observedAt` less `sourceAt`), because a run is a record of the past; the run time sits in the header.

## States

Loading skeleton in the final layout, run read error with "Try again", stale (a reading flagged stale: "old" on its chip and a "Stale" tag), long reason with "More", watch-only (same panel; nothing here signs), human proposal and a run with nothing to show (both absent).

## Checks

```
npm -w @opensquadron/web test                                                 # model.test.ts
npx playwright test -c apps/web/src/panels/why/tests/playwright.config.ts     # both widths
node apps/web/src/panels/why/tests/shots.ts [outDir] [filter]                 # captures
```
