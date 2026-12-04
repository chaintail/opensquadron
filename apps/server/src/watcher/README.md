# Proposal watcher

The watcher polls only squadrons with active device subscriptions. `squadsProposalSource(rpc)` uses
`@opensquadron/squads` to read finalized multisig, proposal and transaction accounts. Proposal
discovery uses the package's GPA/index-walk behavior, and returned views carry its verified account
read receipts. This is a convenience projection; clients must perform their own signing-path reads.
The source never calls `Rpc.send`, constructs a transaction or holds a member key.

Every poll walks all proposal pages, fifty per page, up to one hundred pages. Reaching that explicit
bound fails the squadron without committing a partial observation; an operator can raise `maxPages`
when constructing the source. The package's default per-page fallback scan bound also applies.
One failing squadron is reported by address and does not prevent another from being polled or
pending deliveries from being retried. Provider errors and secrets are not copied into results.

The first observation of an active non-stale proposal sends `proposal.new`. Drafts establish a
baseline and produce no event until activation. First seeing an approved proposal sends new and
approved events, and an unlocked event if its wait has elapsed. An approved stale vault or batch
can still unlock; an approved stale config cannot. First seeing historical executed, rejected or
cancelled proposals only establishes a baseline. A later observed execution sends executed, even
if polling missed the intermediate approved state. Terminal state, older timestamps and older
slots cannot regress the stored observation. Reaching a time lock is checked each poll and is
deduplicated independently from approval. Rejected/cancelled have no frozen push type.

Agent, risk and intelligence producers can use the runtime's `publish` function for `agent.proposal`,
`position.health`, `policy.breach` and `audit.verdict`. They supply a stable source `eventId`, squadron,
optional proposal index/market and severity. Different source ids permit repeated health or audit
events; retries reuse the same id. The watcher does not infer agent identity from member permissions
or manufacture position/risk readings.

## Integration change request

Ownership permits edits only under `src/watcher/**` and `src/notify/**`. Core currently discovers
only `src/routes/<area>/index.ts` and has no notification lifecycle hook. The owned composition
function is ready for the integration owner:

```ts
import { createNotificationRuntime } from "../../watcher/index.ts";

// Construct once with core's existing services, before mounting the final error handlers.
const notifications = createNotificationRuntime(core, {
  rpc,                         // Rpc configured with two independent endpoint hosts
  webOrigin,                   // HTTPS origin used in proposal links
  senders: {
    telegram: { botToken },     // read from the host secret environment
    fcm: { projectId, accessToken }, // bounded, refreshing OAuth access-token provider
    webhook: { origins, secretFor }, // operator-controlled allowlist and per-recipient secrets
  },
});
app.use("/v1", notifications.router);
notifications.start();

// During shutdown, before core closes its database:
await notifications.close();
```

The integration owner adds `src/routes/devices/index.ts`, exporting a configured router using this
runtime, and wires exactly one watcher startup and awaited shutdown in core. The router must share
the runtime's database and sender configuration. No unowned file has been modified here. Merely
importing these modules starts no polling and makes no external calls. The runtime and direct
watcher both expose polling for a one-shot job. `close()` drains active polling and delivery work;
the caller owns the shared SQLite connection. Scheduling uses an unreferenced timer and schedules
the next poll only after completion.

## Verification

Run from the repository root using Node 24:

```sh
python3 apps/server/src/watcher/verify.py server-test npm -w @opensquadron/server test
python3 apps/server/src/watcher/verify.py typecheck npm run typecheck
python3 apps/server/src/watcher/verify.py guards scripts/guards/all --base main --task SRV-05
```

The wrapper retains full logs under `/tmp`, writes input and log hashes under `watcher/evidence/`,
compares receipt/log hashes and prints one summary line. Inspect only a failing log's first error
or final forty lines. Test inputs are the repository's local LiteSVM binaries and snapshots or
handwritten contract fixtures. Acceptance instruments the real Squads lifecycle, the shared Squads
reader, the durable outbox, both sink calls and both HTTP request serializers. A repeat poll and a
reopened SQLite database verify deduplication and retry isolation. The local RPC adapter fabricates
read receipts for local bytes; it does not establish independence of live endpoints.

HTTP route tests run over Unix sockets with temporary route folders and clean up listeners,
databases and temporary files. No TCP port, VM lease, live chain transaction, live notification,
paid endpoint or API key is used. Telegram/FCM delivery to a physical device and the production
webhook endpoint remain unchecked; provider credentials and the integration startup wiring settle
those checks. All offline test sends use injected transports.

The repository-wide guard run currently rejects three pre-existing text-gate findings in
`packages/market/src/coingecko/README.md`, `index.ts` and `smoke.ts`. The same command with
`--head main` reproduces them. These files are outside SRV-05 ownership and require the market
owner's correction. `check-guards.py` compares the current and control diagnostics and fails on
any added finding; it does not claim the full repository guard is green.
