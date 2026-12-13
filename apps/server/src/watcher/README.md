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

Only a fresh active vote triggers `proposal.new`. First seeing an approval triggers
`proposal.approved` for a vault, batch or current configuration. A stale vault or batch
approval survives a squadron change. A stale configuration cannot execute and generates
no approval or unlock notice. Drafts, stale active votes and terminal history stay quiet.
The treasury count can include drafts before any vote or alert.

The watcher checks the recorded time lock each poll. A verified approval with a known,
elapsed wait can trigger `proposal.unlocked` once, independently of the approval notice.
Members still need permission, current account checks and simulation to execute.
A later observed execution triggers `proposal.executed` even if the watcher missed approval.
Terminal state, older timestamps and older slots cannot regress the stored observation.

The same committed observation triggers one `watcher.proposal` event on first seeing an
open decision, including a draft that went straight to approved between polls.
A rolled-back page never wakes an agent duty. The host controls duty scheduling and
pausing. Private delivery still checks device subscriptions and current membership.

Agent, risk and intelligence producers can use the runtime's `publish` function for `agent.proposal`,
`position.health`, `policy.breach` and `audit.verdict`. They supply a stable source `eventId`, squadron,
optional proposal index/market and severity. Different source ids permit repeated health or audit
events; retries reuse the same id. The watcher does not infer agent identity from member permissions
or manufacture position/risk readings.

## Integration

[Server core](../core/README.md) owns one watcher and the shared SQLite connection.
It creates a runtime only when at least one sender is fully configured. The listener
starts before polling. Each subsequent poll runs after the previous one finishes.
Shutdown drains active delivery and polling before closing the database.

The runtime uses two independent endpoints for proposal reads, the approved HTTPS app
origin for links and a fresh membership check for private delivery. Management routes use
the same registration store and sender scopes. [Consent and recovery](../notify/README.md)
cover private Telegram pairing, device-token rotation and owner revocation. Importing
the modules alone starts no polling or external calls.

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
paid endpoint or API key is used. All offline test sends use injected transports.
Physical device delivery and live webhook acceptance require separate authorized validation.
