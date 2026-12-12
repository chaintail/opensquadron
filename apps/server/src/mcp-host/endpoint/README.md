# MCP endpoint

`createMcpToolRegistry` from `@opensquadron/mcp/server` compiles the frozen
`opensquadron-tools.json` at startup and requires implementations for all 13 tools.
Each input, output and private result metadata is checked against the compiled
closed JSON Schema. Frozen runtime schemas also enforce refinements such as the
u64 ceiling. The ordinary `@opensquadron/mcp` export contains handler types only;
SDK hosting and network services stay behind `./server`.

`createMcpEndpoint` returns an Express router mounted at `/`. Every POST gets a
fresh protocol server and Streamable HTTP transport with session management
disabled. There is no session map or shared principal. Authentication runs on
initialization, tool listing and tool calls. Named-squadron calls check current
membership and the declared scope before dispatch. An unexpected Origin is
rejected, bodies are bounded, and GET/DELETE are 405. Successful replies use the
transport's JSON response mode. Close events close the protocol transport and
cancel pending work. Provider exceptions never enter the public error body.

Use `createAuthenticatedMcpEndpoint({ auth, services, readMember, origin })` for
production composition with MCP-02. It wires every draft through
`auth.draftResult` and submission through `auth.submitConfirmed`. Only a stored,
hash-bound draft reaches `services.submitProposal`. Confirmation codes travel in
`_meta` only. The private tool keeps the contract's app-only metadata. The agent
check happens inside `submitConfirmed`, after the capability is consumed, so a
paused or removed agent returns the wallet link without invoking submission.
The agent host must also recheck its permissions at the actual write boundary.
Visibility metadata alone does not authorize a submission.

`services` supplies nine read handlers, three draft builders returning
`DraftCard`, and `submitProposal(request, context)`. Handlers receive the verified
principal and a cancellation signal. Squadron discovery must filter its results
by current membership. Card resources belong to MCP-03; local authentication and
stdio lifecycle belong to MCP-04. No handler substitutes invented service data.

`createReadToolHandlers` supplies `get_treasury`, `get_positions` and
`get_exposure` from SRV-03's `ReadSource` and exact risk projection. Treasury
allocation groups holdings by mint and includes venue collateral plus unrealized
PnL once. Every share division explicitly uses eight decimal places and half-even
rounding. The policy host must supply current evaluations; failure to read them
fails the call. The treasury card includes only breached rules. Optional spending
and runway fields are absent until spending inputs are supplied. Position and
valuation coverage, missing accrued charges and vault-index discovery limitations
are those documented in SRV-03. These are read projections; human signing still
requires independent device account reads and hold-to-confirm.

Core currently loads only `src/routes/<area>/index.ts`; it does not load
`src/mcp-host`. Mount this router before core's final 404/error handlers and mount
OAuth metadata/provider routes before core's JSON body parser. This requires a
core integration change outside MCP-01 ownership. Supply the real read, policy,
intelligence, draft and agent services when composing the production host. The
endpoint does not automatically install itself or start a listener on import.

Run jobs from the repository root through the evidence wrapper:

```sh
python3 apps/server/src/mcp-host/endpoint/verify.py mcp-test npm -w @opensquadron/mcp test
python3 apps/server/src/mcp-host/endpoint/verify.py server-test npm -w @opensquadron/server test
python3 apps/server/src/mcp-host/endpoint/verify.py typecheck npm run typecheck
python3 apps/server/src/mcp-host/endpoint/verify.py guards scripts/guards/all --base HEAD --task MCP-01
python3 apps/server/src/mcp-host/endpoint/verify.py live node apps/server/src/mcp-host/endpoint/live-check.ts
```

The first four jobs run offline. Endpoint HTTP tests bind private Unix sockets
and acquire no TCP port. In-process acceptance replays hash-pinned public mainnet
reads through the real chain reader, registers 13 tools and validates the treasury
card. The opt-in live check repeats the in-process instrument and exercises the
HTTP endpoint against the same public mainnet treasury. It records raw RPC
responses under `evidence/live-mainnet.json`, restricts RPC methods to reads, uses
no key or paid provider, and writes no transaction. Its principal is a controlled
local identity selected from the on-chain members; it proves neither wallet login
nor a browser card. This proof host has no configured policy. A zero balance does
not prove a funded position. G-MCP1 still settles ChatGPT visibility and OAuth
interoperability; MCP-03 settles rendered cards.

The earlier failed HTTP check exposed the installed transport's acceptance of
batch arrays; the host now rejects multiple messages per POST. The failed replay
check used the last reply for repeated RPC requests, mixing snapshot slots. An
unchanged SRV-03 replay passed as the control, and ordered replay queues fixed the
instrument. Temporary logs stay in `/tmp`; committed receipts record command,
counts, input hashes, declared output hashes and duration.

A repeat live attempt returned a bounded tool error on its HTTP treasury call.
The frozen offline replay and the unchanged live driver passed afterward. The
exact upstream exception from that attempt was not retained; its failed receipt
is preserved as `evidence/live-repeat-failure.json`.

The hosted endpoint resolves an OAuth connection for each HTTP request. Calls
are limited to the squadron named at consent, including `list_squadrons`. The
current member and grant are checked again before a tool handler runs. Hosted
confirmation codes stay with the original grant. Initialization and listing
tools do not count as tool activity. The local reader supplies its own identity
and has no hosted connection state.
