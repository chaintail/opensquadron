# MCP-02 handoff

Primary deliverable: OAuth/SIWS host and confirmation-code store in this folder.
Second deliverable: offline security acceptance coverage and integration instructions in README.md.
The task depends on F-11's frozen contracts and SRV-01's core services; both are present.
No VM lease, shared build slot, provider key or funded wallet is required. No live processes remain
after the tests; HTTP fixtures close their Unix sockets and databases in test cleanup.

The auth acceptance suite covers OAuth discovery, real Ed25519 login, PKCE bindings, code replay,
refresh rotation and revocation; member and agent permission changes; CSRF and origin checks;
confirmation secrecy, draft binding, expiry, concurrent consumption and submission failure; the
wallet fallback link; and SQLite adapter persistence semantics. Required validation receipts live
in evidence/. They state the instrument and exact counts. Runtime evidence is offline only.

Next executable step after integration: SRV-06 mounts createMcpAuth(...).router at '/' before the
final missing-route handler, supplies persistent issuer/cookie configuration and fresh member and
agent readers, and configures trusted proxy handling at its sanitizing edge. MCP-01 calls the
auth host's draftResult and submitConfirmed methods. MCP-03 consumes confirmation metadata only
from its card. Run G-MCP1 with an actual connector and arrange the planned cross-family review.
These edits belong to other owners and were not made here. Real wallet browser execution remains
unchecked. No remote or push is authorized by the task brief.
