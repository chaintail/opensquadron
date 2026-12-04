# SRV-01 handoff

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
