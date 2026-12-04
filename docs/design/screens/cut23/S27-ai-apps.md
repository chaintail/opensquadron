# S27 AI apps (MCP setup)

Apps: web desktop and web 390 (P1, Cut 3). Not on Android or iOS. Builder: WEB-25 (`apps/web/src/features/mcp/`), on MCP-02. The plan names this screen "MCP setup"; on screen it is "AI apps" (README open decision 2).

## Design intent

1. A member connects ChatGPT or another AI app to the squadron, sees which apps are paired and what each may do, and removes one.
2. First: the server address with copy; then the way to sign in; then paired apps; then the tool list by scope.
3. The primary action is "Copy" on the server address; "Remove" on a paired app is the destructive one.
4. Never show the single-use confirm code or a bearer secret after it was first shown, and never list `submit_proposal` as something a model can call.
5. It should read like a ground station's list of cleared aircraft: frequency, who is cleared, for what.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Tolerance | Token role |
|---|---|---|---|---|---|
| Address card | top edge, fraction of window height | ≤ 0.20 | ≤ 0.18 | 0.01 | card |
| Address | lines | 1, `type.mono` | 2 at most, breaks after "/" | none | |
| Copy button | size | `layout.controlHeightSmall`, hit area `layout.touchTarget` | same | 0 | |
| Mode segments | count | 2: "Sign in with wallet", "Access code" | 2 | none | segmented control |
| Paired app rows | height | ≥ 56 px | ≥ 64 px | 2 | |
| Tool groups | order | "Read", "Draft", "Submit" | same | none | |
| Tool rows | count | 13 (9 read, 3 draft, 1 submit) | 13, groups folded after the first | none | |
| Columns | split | 58% address, mode and apps; 42% tools | 1 column | 2% | gap `layout.columnGap` |
| Filled buttons | count | 1 ("Copy" on the address) | 1 | none | |

## Must not change

- Tool names are the contract's (`ToolName`), shown in `type.mono`; friendly names beside them come from this file.
- `submit_proposal` is listed under "Submit" with "Press and hold in the card" and never with a model glyph.

## Layout structure

### Desktop 1280

- Head: title "AI apps".
- **Server address** card: "Server address", the URL ending in `/mcp` in `type.mono`, "Copy" (filled) which turns to "Copied" ✓ for 2 s.
- **Sign in** card: segmented control "Sign in with wallet" (hosted, the default) and "Access code" (local mode).
  - Sign in with wallet: three numbered steps as one-line rows with glyphs: "1 Add the address in ChatGPT", "2 Sign in with your wallet", "3 Pick Read or Read and write".
  - Access code: "Create code" (outline); the code shows once in `type.mono` with copy and "Shown once" in review; then the row reads "Code made 14:02" and "Revoke".
- **Paired apps** section: one row per paired client: client name ("ChatGPT"), scope tags ("Read", "Write"), "Paired 3 Dec 14:02", "Last call 2 min", and "Remove" (outline danger). Remove asks for no dialog: it is a hold of `motion.holdToConfirmMs` on the button ("Hold to remove"), then the row leaves.
- **Tools** section (right column): three groups.
  - "Read" (9): `list_squadrons` "Squadrons", `get_treasury` "Treasury", `get_positions` "Positions", `get_exposure` "Exposure", `list_proposals` "Proposals", `analyze_proposal` "Check a proposal", `get_policies` "Policy", `check_compliance` "Policy check", `simulate_hedge` "Hedge preview".
  - "Draft" (3): `draft_transfer` "Draft a transfer", `draft_swap` "Draft a swap", `draft_perp_order` "Draft a perp order". Caption on the group: "Creates nothing".
  - "Submit" (1): `submit_proposal` "Submit proposal", with "Press and hold in the card" and "Needs an active agent". A × glyph with "Model cannot call" sits on the row.

### Web 390

One column: address, sign in, paired apps, tools (groups folded; "Read 9" opens the group).

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "AI apps" | `type.title` | 1 | | |
| Card labels | `type.placard` | 1 | | |
| Address | `type.mono` | 1 desktop, 2 at 390 | | |
| Steps | `type.body` | 1 each | tabular | numeral first |
| Client name | `type.label` | 1 | | |
| Scope tags | `type.tag` | 1 | | |
| Paired and last call | `type.monoSmall` | 1 | tabular | |
| Tool name | `type.mono` | 1 | | |
| Tool friendly name | `type.body` | 1 | | |
| Group captions | `type.caption` | 1 | | |

## Data

- `MCP_ENDPOINT_PATH` and the server URL for the address; `OAUTH_PATHS` for sign-in.
- `OAuthClientRegistration` (client name, issued at) for paired apps until a paired-client type with scope and last call exists (change request in README); `McpScope` for the tags.
- `ToolName` and the tool contract's visibility for the tool groups.

## States to render

Default with ChatGPT paired, no paired apps ("No AI apps yet", "Add the address in ChatGPT.", action "Copy"), access code just created (shown once), access code made (hidden), remove holding, removed, no server (the screen is absent from the rail and More), 320 px, font scale 1.3.

## Motion

Shared tables. "Copied" swaps in place with no movement. A removed row collapses its height over `motion.normalMs` after its content fades over `motion.fastMs`.

## On-screen words

"AI apps", "Server address", "Copy", "Copied", "Sign in", "Sign in with wallet", "Access code", "1 Add the address in ChatGPT", "2 Sign in with your wallet", "3 Pick Read or Read and write", "Create code", "Shown once", "Code made 14:02", "Revoke", "Paired apps", "ChatGPT", "Read", "Write", "Paired 3 Dec 14:02", "Last call 2 min", "Remove", "Hold to remove", "Keep holding", "Tools", "Draft", "Submit", "Squadrons", "Treasury", "Positions", "Exposure", "Proposals", "Check a proposal", "Policy", "Policy check", "Hedge preview", "Draft a transfer", "Draft a swap", "Draft a perp order", "Creates nothing", "Submit proposal", "Press and hold in the card", "Needs an active agent", "Model cannot call", "Read 9", "No AI apps yet", "Add the address in ChatGPT.", "Could not read paired apps.", "Try again".

## Test ids

`s27`, `s27-address`, `s27-copy`, `s27-mode-wallet`, `s27-mode-code`, `s27-code-create`, `s27-code`, `s27-code-revoke`, `s27-clients`, `s27-client-<clientId>`, `s27-client-remove-<clientId>`, `s27-tools-read`, `s27-tools-draft`, `s27-tools-submit`, `s27-tool-<toolName>`.

## Renders

`S27-1280-day-default.png`, `S27-1280-night-default.png`, `S27-390-day-default.png`, `S27-390-night-default.png`, `S27-390-day-empty.png`, `S27-390-day-code-shown.png`, `S27-390-day-code-made.png`, `S27-390-day-removing.png`, `S27-320-day-default.png`, `S27-390-day-scale130.png`.

## Open decisions

None beyond README open decision 2 (the screen's name).

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
