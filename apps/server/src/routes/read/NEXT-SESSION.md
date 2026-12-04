# SRV-03 continuation

Primary deliverable: four public phone treasury read routes, schema validation and
read-package composition. Secondary deliverable: deterministic HTTP tests, recorded
mainnet replay and hashed verification receipts.

Live schema acceptance passed 4 of 4 responses for public mainnet multisig
`11dEG3B6LHrhpwzScKtx4HNY3Nmdp9uCRvJJpCMoTdS`. It has no current holdings or open
Jupiter positions. The raw mainnet recording is pinned by fixtures/integrity.json
and replayed through the production source and HTTP router offline.

Critical path: final server test/typecheck and ownership/boundary verification,
then commit with `SRV-03: ` on task/SRV-03. No remote or push is authorized.
No shared machine lease or TCP listener is required; HTTP proof uses Unix sockets
and closes the listener in `finally`. No transaction or paid API call is allowed.

Contract request and model limits are in README.md. Never expand the task's owned
paths to resolve those limits. No build is required: Node runs TypeScript directly.

Diagnosis retained in evidence: token-owner queries passed individually on the
public Solana endpoint, but its batched calls failed and PublicNode returned 403.
The production composition now sets batchSize to 1. No outstanding live process,
listener or lease remains. H6 signature history remains explicitly unread; the
contract equity/fee/collateral request and other-venue integration remain open.
