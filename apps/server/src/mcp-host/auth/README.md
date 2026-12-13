# MCP wallet authentication

`createMcpAuth(core, options)` supplies the remote MCP authentication host. It uses the installed
`oidc-provider` and the frozen `@opensquadron/contracts/agentic` interfaces. Its router is mounted at
`/`. SRV-06 must mount it before core's final missing-route handler and leave provider token and
revocation requests as form-encoded streams. The factory does not start a listener or close core's
database. No manifest or shared core file changes are needed in this task.

Supply an explicit public `issuer` origin, persistent `cookieKeys` from the host secret store,
`readMember(multisig, key)` and `readAgent(multisig)`. Both readers must return fresh authorization
state, and reader errors deny access. Cookie keys contain at least 32 bytes each, newest first.
The issuer uses HTTPS; loopback HTTP is accepted for local operation. Behind a trusted TLS edge,
set `trustProxy: true` only when that edge replaces client-supplied forwarding headers. The default
does not trust those headers. Core remains responsible for the database file's private permissions.
Tables use an `mcp_` prefix and preserve core's schema version.

The router serves protected-resource metadata, authorization-server metadata, public client
registration, authorization, token exchange and `/oauth/revoke`. Registration permits HTTPS and
loopback HTTP callback URLs, accepts the frozen public-client metadata only, and never fetches
client URLs. The bearer challenge and protected resource advertise `read` so clients following
the [MCP scope selection rules](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#scope-selection-strategy)
can start without requesting proposal access. The authorization server also supports explicit
`write` requests. Every connection requests fresh consent, even with an existing login.

The page shows the app name, client ID prefix and suffix, callback origin and requested
permissions. Cancel consumes the interaction and returns `access_denied` and the original
state through the OAuth provider. It works while a wallet prompt is pending. The page
discovers Wallet Standard wallets, uses `solana:signIn`, and falls back to `solana:signMessage`.
The user selects a squadron and
the exact signed message binds the interaction, client, permissions, squadron, nonce, origin and
expiry. Core verifies the Ed25519 proof and replay nonce. The temporary core session is removed
immediately and its token is never returned. Login requests also require the interaction cookie,
same-origin request and CSRF value. The page escapes client names, loads its script locally and
disallows framing and inline scripts.

Only authorization code flow with PKCE S256 is accepted. The MCP resource audience is the issuer's
`/mcp` URL. Access tokens last 15 minutes, authorization codes one minute, login challenges five
minutes, and grants and refresh tokens one day. Refresh tokens rotate; reusing a consumed refresh
token revokes its grant. Provider state, signing keys and consumed markers persist in SQLite.
Keep this database private and back it up with the other server state; rotating cookie keys keeps
the previous keys during migration. Opportunistic pruning removes expired authentication records.

`authenticate(authorization)` validates the opaque bearer token and returns a frozen-contract
`McpPrincipal`. Set the host's `challenge` string as `WWW-Authenticate` on an unauthenticated MCP
response. Tokens are accepted only for the MCP audience and a live grant. For every resource call,
call `assertAccess(principal, multisig, scope)` with the actual squadron named by the tool. Scope
checks alone are insufficient. Member discovery without a named squadron must filter its results
by current membership. The local-token host supplies its own authenticated `mode: 'local'`
principal and uses the same resource checks.

Write consent requires a stored active agent whose current on-chain permissions are Initiate only.
This is checked at challenge creation, proof completion, token issuance, refresh and submission.
An absent, paused, removed or overprivileged agent cannot acquire write permission. The bearer
token never supplies a key for approval or execution. Membership reads here authorize the read
service; human transaction signing still requires independent device reads from two endpoints.

MCP-01 should return `await auth.draftResult(principal, card)` for each draft. It checks membership,
validates the card with the frozen schema, assigns a fresh draft id, and returns the raw confirm
code only as `_meta['opensquadron/confirmCode']`. Do not copy `_meta` into text, structured content,
logs or tool errors. Confirmation records contain the code's SHA-256, the principal key and mode,
the squadron, canonical draft request bytes and their SHA-256. Their lifetime is at most five
minutes. Each draft gets an independent capability.

The private `submit_proposal` handler must call
`auth.submitConfirmed(principal, input, request => agentSubmit(request))`. It checks write scope
and current wallet membership, atomically consumes the matching capability, then checks the
agent before invoking the callback with the stored request. A concurrent call, wrong code,
different principal, different squadron, expired draft or changed stored bytes fails. A failed
submission requires reviewing a fresh draft; an uncertain send is never automatically retried.
If the agent is no longer eligible, it returns the frozen `openInApp` result with a draft fragment
link, without invoking submission. The agent host must also recheck its state at the actual write
boundary. Keep `submit_proposal` app-only, as declared by the frozen tool contract. That visibility
declaration does not replace the capability check.

Validation commands run from the repository root:

```sh
python3 apps/server/src/mcp-host/auth/verify.py acceptance node --test --test-reporter=tap apps/server/src/mcp-host/auth/auth.test.ts
python3 apps/server/src/mcp-host/auth/verify.py server-test npm -w @opensquadron/server test
python3 apps/server/src/mcp-host/auth/verify.py typecheck npm run typecheck
python3 apps/server/src/mcp-host/auth/verify.py guards scripts/guards/all --base HEAD --task MCP-02
```

The HTTP acceptance tests use Unix-domain sockets and generated in-memory wallet keys. They make
no external requests and submit no chain transactions. Each wrapper writes a receipt under
`evidence/` with command, result, counts, source hashes, duration and the temporary log's hash.
Failures are diagnosed against the unchanged core SIWS test driver before another implementation
batch. Temporary logs are outside the repository; only their receipts are committed.

Unchecked integration work belongs to SRV-06 (mounting, trusted edge and agent readers), MCP-01
(tool handler wiring and private visibility), MCP-03 (card hold-to-confirm), and G-MCP1 (ChatGPT
developer-mode OAuth and visibility). A real wallet browser run and the cross-family signing-path
review remain external checks. No chain or device result is inferred from offline HTTP tests.

Protocol references: [oidc-provider](https://github.com/panva/node-oidc-provider) and
[Sign In With Solana](https://github.com/phantom/sign-in-with-solana).

## Connected apps

The signed-in wallet manages its connections through `GET /v1/mcp/clients` and
`DELETE /v1/mcp/clients/:id`. Both require a member session issued by core.
A connection uses the public OAuth client id. The list combines the same client's
active permissions across squadrons, orders by newest consent and records the
last tool call. Disconnecting revokes all of that client's grants for this wallet
in a single database transaction, even if the wallet has since left the squadron.
Other wallets and other clients keep their own grants.

Use `connection(header)` for hosted calls. Its request-scoped binding carries the
consented squadron, checks that a grant is still current and separates pending
confirmations by grant. The plain principal alone is insufficient for dispatch.
Local snapshot readers do not authorize with this host and are managed locally.
