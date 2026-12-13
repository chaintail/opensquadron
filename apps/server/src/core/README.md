# Server core

Node 24 runs the TypeScript source directly. Start with `npm -w @opensquadron/server start`.
Set `PORT` to the allocated worktree port and `SIWS_ORIGIN` to the web application's origin.
Use HTTPS, or HTTP on loopback for local work. The process binds to `HOST` (default `127.0.0.1`).
There is no automatic port fallback.

`DATABASE_PATH` defaults to `state/opensquadron.sqlite`, relative to the process working directory.
Use an absolute persistent path in deployment. Core creates the parent directory with mode 0700
and the database with mode 0600, refuses symlinks and files readable by other users, and uses
SQLite WAL, a schema version and a busy timeout. Keep the database, WAL and SHM files together.
The `store.db` connection is available to server components for their own tables; core owns only
`sessions`, `siws_nonces` and `rate_limits`.

Settings, in addition to those above:

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `SIWS_CHAIN_ID` | `mainnet` | `mainnet`, `devnet`, `testnet` or `localnet` |
| `SESSION_TTL_MS` | `86400000` | Session lifetime, at most seven days |
| `SIWS_MAX_AGE_MS` | `300000` | Proof freshness, at most ten minutes |
| `RPC_URL` | `https://api.mainnet-beta.solana.com` | Server membership reads |
| `RPC_TIMEOUT_MS` | `5000` | RPC deadline |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Request window |
| `RATE_LIMIT_MAX` | `120` | Requests per direct peer in a window |
| `SESSION_RATE_LIMIT_MAX` | `10` | Additional limit on session exchanges |
| `AGENT_SQUADRONS` | empty | Comma-separated unique base58 multisig addresses served by the hosted agent (empty serves none; unlisted addresses get `404 AGENT_NOT_OFFERED`) |

`GET /v1/health` returns the contracts `HealthResponse`. The slot is null and the provider status
is `not_checked` until a membership read completes. Thereafter it reports the last observed slot
and read outcome; this endpoint does not probe RPC. Health does not expose the RPC URL or credentials.

## Proposal notifications

The served app owns one `createNotificationRuntime` on the shared SQLite connection. It starts
only after the HTTP listener binds, polls subscribed squadrons immediately and then after each
completed poll, and drains polling and notification sends before closing SQLite. `SIGINT` and
`SIGTERM` use that awaited shutdown. Failed route discovery or listener binding closes the runtime
and database without starting polling. Repeated starts and closes do not create additional timers.
`createApp()` callers managing their own listener must call `start()` after binding and await `close()`.
`startServer(config, { socketPath })` supports a Unix listener for offline tests or local deployment.

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | absent | Telegram bot credential from the host secret environment |
| `TELEGRAM_BOT_USERNAME` | absent | Public bot username ending in `bot`, without `@` |
| `TELEGRAM_WEBHOOK_SECRET` | absent | Separate random secret of 32–256 URL-safe characters for authenticated updates |
| `APNS_ENVIRONMENT` | absent | `sandbox` or `production`, chosen for the app build |
| `APNS_TOPIC` | absent | App bundle identifier |
| `APNS_TEAM_ID`, `APNS_KEY_ID` | absent | Apple developer team and signing key identifiers |
| `APNS_PRIVATE_KEY_BASE64` | absent | Base64 of the PEM P-256 provider key from the host secret environment |
| `FCM_SERVICE_ACCOUNT_JSON` | absent | Service account JSON containing `project_id`, `client_email` and an RSA `private_key` |
| `HELIUS_RPC_URL` | `RPC_URL` | First watcher read endpoint |
| `ORBITFLARE_RPC_URL` | absent | Second watcher read endpoint, with a different hostname |
| `WATCHER_POLL_INTERVAL_MS` | `15000` | Time between completed polling cycles, from 1000 to 3600000 ms |

An empty setup starts without provider calls, polling or new notification tables. The public
`GET /v1/notify/telegram/availability` then reports `available: false` and `management: false`.
An existing notification database still permits authenticated removal when all channels are off.
Configured notifications require two independent RPC hosts and an HTTPS `SIWS_ORIGIN`.
FCM obtains tokens from Google's fixed OAuth endpoint using a service account JWT. The
bounded token provider shares concurrent refreshes and refreshes one minute before expiry.

All three Telegram settings and an authenticated webhook are required for
[private pairing](../notify/README.md). A legacy bot token alone leaves Telegram dormant.
Raw chat IDs cannot enroll a person. The web flow requires a member session, a private
code and a separate confirmation. Keep webhook updates, authorization headers and
all destination data out of proxy logs.

For [Apple push](../notify-apns/README.md), supply all five APNs settings. An authorized
member registers the app’s current token and selected events via `POST /v1/devices`.
A change of team, topic or environment requires a fresh registration. `DELETE /v1/devices/:id`
lets the owner remove a private destination even after leaving the squadron. If the
registration response was lost during a token rotation, use the [owner recovery
endpoint](../notify/README.md#delivery-and-recovery) with a protected digest.

APNs, Telegram and FCM recheck membership immediately before delivery. APNs and
Telegram send generic alerts. FCM sends only the event type and routing identifiers.
Android verifies local preferences before displaying generic copy. A Firebase project
change or an older unbound device requires a fresh registration.

The frozen health schema has no watcher field. Its existing `providers` array now includes
`{ id: "proposal-watcher", kind: "rpc", ok, reason }`, describing the read-side polling service.
Reasons are `disabled`, `ready` (constructed but not started), `running`, `poll_failed`,
`delivery_failed`, `stopping` and `stopped`. Disabled is intentionally healthy. The most recent
scheduled cycle determines running/failure state; provider error text, endpoint URLs, destinations
and credentials are never included. A successful cycle records its completion time in `lastLiveAt`;
this is watcher activity, not proof of a live chain read or physical device delivery.

`notifications.test.ts` boots the real server over Unix sockets with local LiteSVM account bytes
and fake provider sinks. It observes one new-proposal delivery, reopens the same SQLite database
through a full server restart and proves no duplicate. It also covers an in-flight send at shutdown,
disabled operation, listener refusal, failure health, authorized APNs device registration,
authenticated Telegram pairing, revocation, FCM-only startup and OAuth token signing and
refresh. Provider delivery and physical devices require separate authorized validation.

## Wallet sessions

`POST /v1/session` accepts the frozen `SessionRequest`: `{ address, message, signature }`.
The signature is base58 Ed25519 over the exact UTF-8 message, following the
[Sign In With Solana format](https://github.com/phantom/sign-in-with-solana#abnf-message-format).
Pass these fields to the wallet's `solana:signIn` feature:

```ts
const signInInput = {
  domain: new URL(origin).host,
  uri: origin,
  version: "1",
  chainId: "mainnet",
  nonce: crypto.randomUUID().replaceAll("-", ""),
  issuedAt: new Date().toISOString(),
};
```

The wallet creates the message. Send its exact returned bytes as UTF-8 text, its address and
its base58 signature to the exchange. URI and domain must match `SIWS_ORIGIN`; chain, nonce,
issued-at and version are required. Optional expiration and not-before are enforced. Issuance
allows 30 seconds of forward clock skew. A proof is usable once, even across process restarts
or concurrent exchanges. Nonces are generated by the client for this single-request exchange;
there is no additional challenge endpoint in the frozen HTTP contract.

The response is a `SessionResponse`. Use its token as `Authorization: Bearer <token>`.
Its lifetime is capped by an explicit expiration time in the signed message.
Only the token's SHA-256 digest is persisted. Expired sessions, consumed proofs and rate-limit
windows are pruned on requests. Session creation proves wallet ownership; it grants no squadron
privilege on its own. The server never receives a wallet key or signs a human's transaction.

## Connected apps

The remote MCP endpoint is `/mcp` on `MCP_ISSUER`, which defaults to `SIWS_ORIGIN`.
OAuth runs under `/oauth`. Both discovery documents live under `/.well-known`.
The member session manages connected clients at `/v1/mcp/clients`. Wallet review links
always point to the web application on `SIWS_ORIGIN`.

Hosted reads use the one squadron in the connection's consent. Even the squadron list
reads just that account. It calculates pending proposals and current health from the
chain. The server checks active policy signatures against current voting members
and the threshold. With no approved policy, `get_policies` still returns the on-chain
settings checks. A missing price, stale feed or obsolete approval cannot yield a clean
compliance result. A memo alone cannot identify an agent. A run link requires a matching
agent creator, squadron, proposal index and stored proposal record. The hosted service
reports this association for review. OpenSquadron separately verifies the creation
transaction, run memo and stored plan.

Portfolio totals cover the known vaults, supported Jupiter markets and each
vault's primary Phoenix trader. `get_positions` lists open legs. A trader with
no open leg can still hold margin or debt. The treasury card names that signed
amount by vault. Only USDC in vaults counts toward runway in this projection.
Missing or conflicting venue evidence prevents a complete valuation.

`READ_VAULT_INDEXES` names additional vaults for the hosted reads, briefings,
audits and policy monitoring. Use comma-separated indexes from 0 through 255.
Only vault 0 and vaults identified by spending limits are discovered automatically.
An extra monitored vault outside the independently verified proposal scope
keeps the watch advisory. The run explains why no proposal was sent.

`analyze_proposal` uses the same payment share as the proposal review route and agent
auditor. It includes net equity at the venues covered by the read service and checks
the age of all observations after market lookups. Missing or stale account evidence
leaves a payment share unavailable and the card requests review.

`simulate_hedge` estimates the change to short exposure on Jupiter using the actual spot
balance and existing short positions. The preview rounds size toward zero at USD6 precision.
An increase uses a fully collateralized size to look up the fee. A decrease requires a
verified full-close fee on a single position. Mixed directions, pending fills and partial
closes without a fee quote are unavailable. The preview gives no assurance of a fill.

Transfers, swaps and perp orders produce a wallet review link valid for five minutes.
The fragment contains the canonical request and its deadline. The server checks the
selected vault, recipient and exact raw amounts where applicable. It reads the relevant
balance even when an unrelated holding cannot be priced. A swap preview uses the G-S1
allowlist and decodes the route. If no current route can be checked, the card requests
a fresh quote in the app. A perp preview without collateral or slippage leaves those
choices to the composer. All drafts require review. A price check can raise a stop.

Wallet swap drafts accept 0 through 200 whole basis points. Omitting the limit uses
50 basis points. Zero requires the full quoted amount. An unavailable quote never
changes the requested limit. Transfer memos must fit 64 UTF-16 code units on one
line without surrounding whitespace, malformed Unicode or control characters.
The server refuses unsupported terms before looking up the requested balance.

The app rebuilds the proposal, verifies the live accounts and requests fresh wallet
authorization. This server path never passes caller-selected actions to the agent,
signs a transaction, votes or executes. A confirmed wallet card keeps its original
deadline if an agent becomes eligible later.

## Router registration and authorization

At startup core discovers every `src/routes/<area>/index.ts`, in name order. A module exports
`router`, a default Express router, or `createRouter(core)`. The factory can be asynchronous.
The default mount point is `/v1`, so a market router declares `/market/prices`, and a read router
declares `/squadrons/:multisig/overview`. An optional `mountPath` export allows another literal
prefix for services such as MCP. Missing areas are absent from the application; an invalid router
fails startup. Adding a folder requires restarting the process and no core edit.

```ts
import { Router } from "express";
import type { CoreServices } from "../../core/index.ts";

export function createRouter(core: CoreServices) {
  const router = Router();
  router.put("/squadrons/:multisig/policy",
    core.auth.requireMember(req => req.params.multisig),
    async (req, res) => {
      // Validate the body and the separately required policy signature here.
      // res.locals.session.address and res.locals.member identify the authorized member.
      // Persist the policy through this area's implementation.
    });
  return router;
}
```

Route owners must attach `core.auth.requireMember` to every privileged operation, selecting the
multisig of the resource being accessed. For device registration select the validated body's
multisig; for deletion look up the stored device's multisig. The check reads the confirmed
Multisig account afresh on every call, validates its owner, discriminator, PDA, bump and member
list, and fails closed on RPC errors. A removed member immediately loses access. HTTP 401 means
no valid session; 403 means the key is not a member; 503 means membership could not be checked.
`requireSession` alone establishes identity, not authorization. Additional action-specific
checks, including a policy write's member signature, belong to the route owner.

Routers can also access services through `req.app.locals.core`. Public chain read routes need
no session. All routes share a direct-peer rate limit; forwarded IP headers are untrusted.
Deploy a separate per-client limit at the reverse proxy when clients share one proxy connection.
Browser reads and bearer preflights are allowed from `SIWS_ORIGIN`, with `Vary: Origin`.
JSON bodies are capped at 16 KiB. Errors use the contracts `ApiError` without exception details.

## Verification

Run `python3 apps/server/src/core/verify.py server-test npm -w @opensquadron/server test`
and `python3 apps/server/src/core/verify.py typecheck npm run typecheck` from the repository root.
Each command prints one summary and writes a hashed receipt under `core/evidence/`; complete
logs stay in temporary files. Tests use Unix HTTP sockets, generated local wallet signatures,
the independent Squads SDK vectors and injected RPC responses. They make no network calls.
