# VEN-02 handoff

Primary deliverable: frozen InnerPlan open/close builders, independent decode,
request settlement and error mapping. Dependencies: contracts F-02 and testkit
F-07; both present. No shared lease or network service is required.

Second deliverable: Anchor parity and malformed-input coverage, plus pinned
local Squads execution evidence. No mainnet transaction is authorized here.

Validation: nine offline acceptance tests and root typecheck pass. The tests
include Anchor byte parity, real Squads CPI open and the expected 6015 refusal
before fill. Receipts and SHA-256 input pins are in `proof/`. No live process
holds a lease. The next executable step after handoff is composition by VEN-01,
then the separately authorized G-J1/VEN-02b keeper proof.

Follow-up: VEN-01 composes the write methods into its PerpsVenue. G-J1 and
VEN-02b supply live keeper proof. A contract request is needed for RPC keeper
transaction evidence to reconstruct outcomes after request cleanup without an
in-memory observation or to attribute overlapping requests on one position.
