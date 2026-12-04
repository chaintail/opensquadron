# Keeper transaction evidence in Rpc

Request: add a read-only transaction-evidence method to the frozen `Rpc`
contract. It should return a signature, slot, transaction outcome, Jupiter
instruction identity and referenced request/position accounts, with raw
transaction bytes available for independent validation. The exact API and
schema belong to the contracts and Solana owners.

Reason: the existing interface provides account snapshots and signature
statuses, but cannot look up the keeper transaction that filled or rejected a
request. Jupiter removes market requests after either outcome. A caller that
begins watching after that cleanup cannot reconstruct the outcome from a
missing account. Overlapping requests also need transaction evidence for
attribution, even when their net position-size change matches one request.

Current behavior: the write area tracks a previously observed pending request
against its position baseline, returns explicit unresolved states without that
baseline, and never manufactures fill or refund signatures. This change is
needed for stateless reconstruction and concurrent-request attribution. It is
not needed for the offline instruction/Squads acceptance or for signing.

Ownership: no contracts, Solana implementation, workspace manifest or lockfile
was changed by VEN-02. No new network submission capability is requested.
