# Contracts agentic (contracts-agentic-v1)

The agentic contracts of OpenSquadron: policy and policy evaluation, agent runs, the model interface, the bodies of the policy, agent and MCP routes of PLAN section 4.3, the MCP tool contract with its 13 tools, and the data of the four ChatGPT cards. Import by package name: `@opensquadron/contracts/agentic`. Core names come from `@opensquadron/contracts`; nothing here redefines them.

## Layout

| Path | Content |
|---|---|
| `src/agentic/canonical.ts` | `canonicalJson`: the byte form every agentic hash is taken over |
| `src/agentic/policy.ts` | `Policy`, `PolicyEvaluation`, `POLICY_RULES`, `policyHashInput`, `policySigningMessage`, `parseRule` |
| `src/agentic/run.ts` | `AgentRunRecord`, `NamedReading`, `AgentRunOption`, `LlmProvider`, `acceptChoice`, `agentMemo`, `runIdFromMemo` |
| `src/agentic/agent.ts` | `AgentView` (S22) and the agent route bodies |
| `src/agentic/tools.ts` | Inputs and plain outputs of the 13 tools, `DraftRequest`, `DraftMeta`, `SubmitProposalResult` |
| `src/agentic/cards.ts` | `TreasuryCard`, `ProposalCard`, `RiskCard`, `DraftCard` (C1 to C4), `CARD_TEMPLATES`, `draftPath`, `worstVerdict` |
| `src/agentic/oauth.ts` | `McpScope`, OAuth 2.1 metadata, registration and token bodies, `McpPrincipal` |
| `src/agentic/panels.ts` | `WhyPanelInput`: `DetailPanelInput<AgentRunRecord>` with `run` validated |
| `src/agentic/hooks.ts` | `AGENTIC_DATA_HOOKS`: `usePolicy`, `useAgent`, `useAgentRuns`, `useAgentRun` |
| `src/agentic/contract.ts` | Shape of the tool contract file, `TOOL_NAMES`, `TOOL_SCHEMAS`, `ToolIO` |
| `src/agentic/compile.ts` | `compileToolContract`, `schemaProblems`, `modelVisibleTools` |
| `src/agentic/registry.ts` | `AGENTIC_SCHEMAS`: every named agentic schema |
| `mcp/opensquadron-tools.json` | The tool contract: scopes, cards, and per tool its scope, visibility, input, output, card and result `_meta` |
| `schema/agentic/<Name>.json` | One JSON Schema per agentic name; core names are referenced as `../core/<Name>.json` |
| `schema/agentic/agentic.schema.json` | The agentic names and every core name they reach, under `$defs` |
| `schema/agentic/mcp-tools.json` | The compiled tool list, as the MCP host registers it |
| `openapi-agentic.yaml` | OpenAPI 3.1 for the policy, agent, MCP and OAuth routes; self-contained components |
| `fixtures/agentic/` | One policy, one agent run, four card payloads; `index.json` maps file to schema name |

## Commands

```
npm -w @opensquadron/contracts test                    # core and agentic: fixtures, generation check, tool contract
npm -w @opensquadron/contracts run typecheck           # includes the schema-to-type identity checks
node packages/contracts/src/agentic/generate.ts        # rewrite schema/agentic and openapi-agentic.yaml
node packages/contracts/src/agentic/generate.ts --check
```

`schema/agentic/**` and `openapi-agentic.yaml` are generated; edit the zod schemas or the tool contract and run the generator. The test suite fails when a generated file is out of date.

## The tool contract

`mcp/opensquadron-tools.json` is the one source of the MCP tools. Each tool names its input and output by schema name. `compileToolContract()` turns it into MCP tool definitions at start-up: a self-contained `inputSchema` and `outputSchema` per tool (the named schema at the root, everything it reaches under `$defs`), annotations, and `_meta` with `openai/outputTemplate`, `openai/visibility`, `openai/widgetAccessible` and `securitySchemes`. It refuses a contract that

- is not the 13 tools of section 2 in order (`list_squadrons`, `get_treasury`, `get_positions`, `get_exposure`, `list_proposals`, `analyze_proposal`, `get_policies`, `check_compliance`, `simulate_hedge`, `draft_transfer`, `draft_swap`, `draft_perp_order`, `submit_proposal`), or pairs a tool with other schemas than `TOOL_SCHEMAS`;
- names a scope, card or schema that does not exist, or gives a tool a card that renders another shape;
- compiles to any schema with a JSON `number`: amounts, prices and percentages are exact decimal strings, and counts, indexes and basis points are bounded integers;
- compiles to an object that accepts undeclared properties, or to an untyped schema. Maps (`effect`, `Finding.inputs`) are typed maps.

| Tools | Scope | Visibility | Card |
|---|---|---|---|
| the nine read tools | `read` | public | `get_treasury` C1, `analyze_proposal` C2, `check_compliance` and `simulate_hedge` C3 |
| `draft_transfer`, `draft_swap`, `draft_perp_order` | `read` | public | C4; the result `_meta` carries `DraftMeta` |
| `submit_proposal` | `write` | private, widget-accessible | none; called by C4's press-and-hold |

## Choices where section 4.2, 4.3 or 3.8 leaves room

1. **Policy hash and signature.** `hash` is SHA-256, lowercase hex, of `canonicalJson` of the policy without `hash`, `signedBy` and `sig`. The member signs the UTF-8 text `policySigningMessage(multisig, policy)` (four lines: `OpenSquadron policy`, `multisig: …`, `version: …`, `hash: …`) with the wallet's message signing; `sig` is the base58 Ed25519 signature. Naming the multisig stops a policy signed for one squadron from being stored for another. Hashing is left to the reader (`node:crypto`, WebCrypto, Kotlin, Swift) so contracts stay free of runtime crypto.
2. **Canonical JSON.** Keys sorted by UTF-16 code unit, no whitespace, JSON string escaping, `undefined` keys dropped, numbers only as safe integers. Used for the policy hash, `AgentRunRecord.inputsHash` and the draft hash the confirm code is bound to (SHA-256 of `canonicalJson(DraftRequest)`).
3. **Whole numbers in the policy.** Section 4.2 types percentages and basis points as `number`; the schemas take integers (percent 0 to 100, bps 0 to 10000, runway months 0 to 120). `monthlySpendUsd` and `maxLeverage` stay exact decimals. So a policy carries no float anywhere, and `get_policies` passes the decimal-strings rule.
4. **Rule ids.** `PolicyEvaluation.rule` is a `POLICY_RULES` id alone or with a subject: `runway`, `singleAsset:JUP`, `hedgeBand:SOL`. Nine advisory rules carry the "Policy" tag; `threshold`, `timeLock`, `agentPermission` and `spendingLimit` carry the "On-chain" tag and are read from the snapshot. `current` and `limit` are in the rule's unit; for a band, `limit` is the bound breached, otherwise the nearer bound. `agentPermission` compares the Squads permission mask (Initiate 1, Vote 2, Execute 4) with `1`.
5. **Named run inputs.** `AgentRunRecord.inputs` are `NamedReading`s: a `Reading<string>` plus `name` (`price.SOL`, `vault.0.USDC.amount`, `position.jupiter.SOL.notionalUsd`). Without a name S24 could not say which reading is which. A `NamedReading` is still a `Reading<string>`.
6. **Option summary.** Each run option carries `summary`, one line for S24 and the `why` panel; it is also what the model receives with the id (`LlmProvider.choose`). `effect` maps a rule id to its value after the option, or names a figure of the option (`closeUsd`).
7. **Model replies.** `acceptChoice(options, reply)` returns the reply only when it parses and names an offered option; anything else is null and the runner applies rule order.
8. **Agent routes.** Section 4.3 lists `POST` and `PATCH` on `/agent`; S22 also needs to read the agent, so `GET /v1/squadrons/:multisig/agent` returns `AgentView` (404 when none). `POST` returns the `addMember` config action with Initiate only; the members propose it themselves. "Run now" is `PATCH { runNow: true }`. Runs list newest first with `limit` and `before`.
9. **Policy route.** `GET` returns the `Policy` (404 when none). `PUT` takes a signed `Policy`; the server checks the hash, that the signer is a member and the signature, and that `version` rises (400, 403, 409). Phones show live evaluations from the latest run record; web evaluates in the browser through `@opensquadron/policy`.
10. **OAuth routes.** `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register` (public clients, PKCE S256), `/oauth/authorize` (the Sign In With Solana page) and `/oauth/token`. Scopes are `read` and `write`. Local mode is a bearer token (`localToken`) or stdio.
11. **Confirm code.** `draft_*` results carry `DraftMeta` in `_meta` only: `opensquadron/confirmCode` (base64url, at least 16 random bytes), `opensquadron/draftId` and `opensquadron/expiresAt`. No output schema names a confirm code; a test checks this. `submit_proposal` takes `{ multisig, draftId, confirmCode }`.
12. **No agent member.** `submit_proposal` then answers `outcome: "openInApp"` with a link. The draft card says up front which path applies (`submitWith: "agent" | "wallet"`). The web link form for a draft is `/s/<multisig>/draft#d=<base64url of canonicalJson(DraftRequest)>` (`draftPath`, `parseDraftFragment`). The draft rides in the fragment, so it never reaches a server log, and the web app rebuilds and decodes it on the device.
13. **Card templates.** `ui://opensquadron/<card>.html`, MIME `text/html+skybridge`, each under `CARD_MAX_BYTES` (300 000 bytes). The `openai/*` `_meta` keys, private visibility and widget-accessible calls are unchecked until gate G-MCP1 settles them; the compiler writes them in one place.
14. **Draft tools are read scope.** They create nothing on chain and return a decoded draft, so they sit with the read tools; only `submit_proposal` needs `write`.

## Fixtures

`fixtures/agentic/` holds the squadron of `fixtures/core/` at a moment when its SOL hedge is 71.4% of SOL spot exposure, above the policy's 25% to 50% band:

- `policy.json`: version 3, signed by the Treasurer. The hash is real; the signature has the right shape but no fixture key has a known secret, so it does not verify. Policy tests sign their own documents.
- `agent-run.json`: run `run-20261204-1150`, triggered by a position change; two options, the rule picks closing 241.85 USD of the Jupiter SOL short (hedge to 36.4%); its proposal is core proposal 6 with memo `agent:run-20261204-1150`.
- `card-treasury.json`, `card-proposal.json`, `card-risk.json`, `card-draft.json`: C1 to C4 for the same moment; the draft is a 5 USDC payment to a first-time recipient (verdict `review`).

The tests tie these together: hashes recomputed, the run's proposal found in the core fixtures with the agent as creator, the card figures equal to the run's. Fixture strings never reach a release build.
