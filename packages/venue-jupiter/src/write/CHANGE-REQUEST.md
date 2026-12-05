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

## FIX-VEN02 update (CR-2)

1. `PerpsVenue.settlement` (`packages/contracts/src/core/venues.ts`): add optional fourth parameter `options?: { baseline?: SettlementBaseline }` (and expose `captureSettlementBaseline`) so callers that hold a pre-execute position/custody snapshot can pass it through the contract interface. Currently implemented additively behind an optional fourth parameter on `packages/venue-jupiter`'s `settlement()`.
2. `Settlement` union (`packages/contracts/src/core/venues.ts`): add a dedicated non-terminal variant `{ state: "notObserved"; request: Address; retryable: true; reason?: string }` (or allow UIs to continue polling retryable `SETTLEMENT_NOT_YET_OBSERVED` / `SETTLEMENT_ENDPOINT_MISMATCH`) so an inconclusive or disagreeing poll is distinct from a terminal failure in `SettlementSchema`. Until contracts adds that variant, `settlement()` returns `{ state: "failed", code: "SETTLEMENT_NOT_YET_OBSERVED" | "SETTLEMENT_ENDPOINT_MISMATCH", retryable: true }` (never `retryable: false`) to remain schema-compatible with frozen `SettlementSchema`.
3. `Rpc` / `RpcHelpers` (`packages/contracts/src/core/rpc.ts`): add read-only `getSignaturesForAddress` and `getTransaction` methods (or a two-endpoint verified history helper) so `settlement()` can route history reads through the injected `Rpc` transport rather than direct `fetch` on the verified endpoint pair.
