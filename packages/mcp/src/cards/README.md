# Cards C1 to C4

The four ChatGPT cards of `docs/design/screens/cut23/C1-treasury-card.md` to `C4-draft-card.md`, each one self-contained HTML file: tokens, the card subsets of the fonts (`fonts/`), the card sheet and the card script are inlined, and nothing is fetched when it opens. The tool's `structuredContent` is written into the page with text-only DOM calls.

| Card | Tool results | Template |
|---|---|---|
| C1 treasury | `get_treasury` | `ui://opensquadron/treasury.html` |
| C2 proposal | `analyze_proposal` | `ui://opensquadron/proposal.html` |
| C3 risk | `check_compliance`, `get_exposure`, `simulate_hedge` | `ui://opensquadron/risk.html` |
| C4 draft | `draft_transfer`, `draft_swap`, `draft_perp_order` | `ui://opensquadron/draft.html` |

## Layout

| Path | Content |
|---|---|
| `client/` | The card in typed sources: exact formats, wording port, rules, checks, views (pure functions to node trees), the run-time. Only erasable TypeScript, one `import` per line |
| `client.generated.js` | The browser script built from `client/` by `build.ts`; committed, and a test fails when it is stale |
| `styles.ts` | The card sheet, tokens through CSS variables only |
| `template.ts` | Assembles a template: prunes `tokens.css` to the variables the card reads, inlines the faces the card uses from `fonts/`, adds sheet and script |
| `fonts/` | The card subsets of OS Sans and OS Mono, `coverage.json` and `subset.py`, which cuts them from `packages/ui-tokens/fonts` |
| `server.ts` | `cardTemplate`, `cardResources`, `fixtureCardHtml` (the `./server` export) |
| `states.ts`, `targets.ts`, `render.ts` | The fixture renderer: every state of the card files, their numeric targets, one headless capture per render |
| `renders/` | The PNGs named in the "Renders" lines, and `measure.json` with the measured sizes and the verdict of each target |
| `index.ts` | `cardView` and the node types, without any Node or DOM use |

## Commands

```
npm -w @opensquadron/mcp test
node --disable-warning=ExperimentalWarning packages/mcp/src/cards/build.ts [--check]
node --disable-warning=ExperimentalWarning packages/mcp/src/cards/render.ts [--out DIR] [--only NAME,NAME] [--no-shots]
```

`render.ts` needs Chrome (`$CHROME_PATH` or `/usr/bin/google-chrome`). The page runs with no name resolution, so a request to the outside fails the run.

## What a card relies on from the host

Optional, each one: `window.openai.toolOutput`, `toolResponseMetadata` (the draft's confirm code, read only to hand it back), `widgetState`, `setWidgetState`, `theme`, `callTool`, `sendFollowUpMessage`, `openExternal`, `notifyIntrinsicHeight`, and the `openai:set_globals` event. Without them the card still renders and its links still open. Their exact shapes in ChatGPT are unchecked until the connector runs (gate G-MCP1).

## Rules the code holds

- The attribution of C1 and C3 is the one in the tool result; C2 and C4 use the line of `docs/listings/coingecko-attribution.md`. A test holds both to that file.
- Decoded lines come from the wording table through a port of `describe()`; a test compares both for every action kind.
- A link opens only as https, or http on this machine.
- The press and hold of C4 is the only path to `submit_proposal`; a click never reaches it. The confirm code is never put into the page.
- Money and percents stay exact decimal strings; no number holds them.
