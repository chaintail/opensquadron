# MCP-01 handoff

Primary deliverable: contract registration for 13 tools and the stateless
Streamable HTTP endpoint. Secondary deliverable: offline replay, live read-only
mainnet evidence and the integration instructions in README.md.

Dependencies: frozen F-11 contract, SRV-03 read source, MCP-02 authorization.
No scarce build slot or VM lease is required. Tests use in-process transports or
private Unix sockets. No live process should remain after verification.

The endpoint and the confirmation adapter are implemented. All service handlers
are required at startup; the three treasury read handlers are supplied here.
Other tool business services are injected through the typed McpServices boundary.
Drafts and submission use MCP-02's real capability store and active-agent checks.

Next executable integration step: a core owner must mount the endpoint and OAuth
router before the terminal handlers/body parser as described in README.md. Core
currently discovers only src/routes and cannot discover src/mcp-host. Wire the
remaining service implementations, then run G-MCP1 with MCP-03 card resources and
the hosted or MCP-04 local authentication provider. MCP-01 cannot edit core,
card/local areas or shared manifests. No frozen-file change is required.

Acceptance and verification commands and instrument limitations are in README.md.
Evidence lives in evidence/; acceptance-receipt.json pins the final selected
receipts and live output. Compare hashes by script, never by reading raw logs.
