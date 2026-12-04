# WEB-02b handoff

Primary deliverable: the browser live provider and public-mainnet snapshot/proposal/balance proof.
Secondary deliverable: offline hook contracts, browser verification and integration documentation.
The only scarce external resource is the keyless public RPC request budget; no VM lease is used.

Only `apps/web/src/data/live/**` is owned. Production startup must be connected by WEB-01 or
WEB-14. Add a direct `buffer` dependency to the frozen web manifest at a contract checkpoint.
Discovery remains an address supplier until SQ-05 lands. DEC-02 supplies config actions;
the current provider flags those undecoded views as dangerous. The full treasury projection must
supply venue equity, margin, liquidity and stress inputs; account equity cannot safely be inferred
from the position contract alone. Proposal intelligence and execution-signature suppliers are
explicit integration inputs. No keyed live provider check was run.

Validation and mainnet receipts are under this directory's `proof/`; each declared output carries
a SHA-256 digest. Temporary diagnostic logs are under `/tmp/web02b-receipts`. The default public
RPC transport uses one method per HTTP request and at most ten verified accounts per request.
The mainnet instrument also paces each endpoint. PublicNode rejects indexed queries without a
personal token, so address discovery uses the first endpoint; verified account reads stay pinned
to both independent hosts. The original public squadron's seven historical proposal PDAs were
independently verified as closed; the proof now uses the public Jupiter vault's multisig.

Next executable step after integration is to mount `createLiveProvider` in the production shell,
register the available complete venue adapters and supply the treasury and intelligence readers.
Refresh signing evidence on the device independently of these cached read projections.

Boundary dependency: the market index re-exports the server credential configuration in its CMC
area. Request a browser-safe public market export through the frozen manifest checkpoint; the
current import uses the required package index. The bundle check proves that the emitted live
JavaScript contains no credential names, but the repository's transitive source guard still
blocks this dependency until the package boundary is repaired. Do not suppress that guard.

Final acceptance passed: web workspace tests, root typecheck, Chromium live reads and all three
public-mainnet hook reads. Ownership passed. The aggregate guard has the single market boundary
failure described above. `proof/acceptance.json` pins the source and output hashes. No job, lease
or server remains running, and no network transaction was sent. Commit locally; no push is allowed.
