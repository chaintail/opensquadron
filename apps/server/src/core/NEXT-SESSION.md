# SRV-01 handoff

## WIRE-SRV05 handoff

Primary: core now constructs one notification runtime, starts it after binding and drains it before
SQLite closes. Environment supplies Telegram, FCM service account and two RPC endpoints; no provider
credentials means no runtime or device routes. Frozen health reports watcher state in providers.
Secondary: operator configuration and lifecycle guidance are in README.md, with offline boot/restart,
shutdown, disabled, failure-health and FCM proofs in notifications.test.ts.
Dependencies: merged SRV-05 notifier/watcher, SQ-01 reader and SOL-01 RPC. No VM lease, shared listener,
live network, paid API or user signing key is required. Tests bind temporary Unix sockets and clean up.
Change request: the integration log's src/routes/devices/index.ts discovery adapter is outside the
core-only grant. Core mounts the existing runtime.router at /v1, so device registration is available.
Live Telegram/FCM device delivery and webhook/APNs environment setup remain separate follow-ups.
Validation receipts are wire-server-test.json, wire-typecheck.json and wire-offline.json in evidence/.
Next executable step: review pinned receipts and the local WIRE-SRV05 commit; no remote or push is
authorized. There are no persistent processes, leases or cleanup state to resume.

Primary deliverable: the server core and its offline acceptance tests.
Secondary deliverable: the router, configuration and authorization integration guide in README.md.
Dependency: the frozen F-02 contracts. No VM lease, external service or API key is needed.

Core is restricted to `apps/server/src/core/**`. Entry is `index.ts`; folders under
`src/routes/<area>/index.ts` are loaded at startup. Follow README.md for exports, mount paths,
session exchange and required membership middleware. No sibling routes or frozen files are edited.

Use `verify.py` for checks and cite the receipt's path and SHA-256. Read a failing log only with
a targeted search or its last 40 lines. Tests use Unix sockets and clean up their server,
database and temporary folders. The production entry accepts SIGINT/SIGTERM and closes its
listener and SQLite connection. No persistent processes or shared resources belong to this task.

The membership decoder is a read-path authorization adapter while SQ-01 is absent. Its output
uses the frozen `MemberPermissions` type and is tested against both F-03 Multisig rent layouts.
It does not participate in device transaction decoding or signing. No live-chain behavior is
claimed; the task's acceptance is offline and requires no live gate.

Next executable step after merge: downstream route tasks add their own folders and attach
`requireMember` to privileged handlers. SRV-06 supplies persistent state, the allocated port,
the signing origin, RPC configuration and the reverse proxy's per-client rate limit.
