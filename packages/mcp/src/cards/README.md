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
| `client/` | The card in typed sources: exact formats, wording port, rules, checks, views (pure functions to node trees), the run-time. The build bundles the shared payment summary and exact decimal arithmetic with esbuild |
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

A hosted transfer draft names a vault and a requested recipient. The member checks the full keys in the card and opens Send to verify the recipient and associated token account. Decoded proposal actions keep the source and destination token accounts. Historical drafts use address labels unless the action matches the hosted request and checks or a confirmed vault simulation identifies both token accounts.

A swap draft shows the requested maximum slippage, including an explicit zero. If the request omitted it, a unique quote check supplies the marked default. The card leaves an unknown limit unspecified. The app requests a new quote only after the member accepts the details.

A sandboxed MCP App starts with `ui/initialize` through its parent window. After the handshake the bridge pins the parent's origin, accepts complete tool results, follows theme changes and reports its size. Tool calls and opening links rely on the corresponding host capabilities. Teardown clears the results and rejects outstanding requests. Hosts that inject `window.openai` use that bridge directly. Only the host can supply the tool output. An empty frame stays blank until a result arrives.

Drafts show a deadline even when the next step is a wallet. The hold checks the active draft ID and expiry against the private response metadata. An interruption, expired draft or changed result cancels the hold. A new draft never inherits a prior submission. Tests exercise the protocol locally. Real ChatGPT host behavior remains an integration check.

The risk card keeps breaches visible and puts the list of passing checks and the hedge comparison in keyboard-operable disclosures.

## Rules the code holds

- The attribution of C1 and C3 is the one in the tool result; C2 and C4 use the line of `docs/listings/coingecko-attribution.md`. A test holds both to that file.
- Decoded lines come from the wording table through a port of `describe()`; a test compares both for every action kind.
- A link opens only as https, or http on this machine.
- The press and hold of C4 is the only path to `submit_proposal`; a click never reaches it. The confirm code is never put into the page.
- Money and percents stay exact decimal strings; no number holds them.
