# VEN-04 handoff

Primary deliverable: offline Percolator write acceptance through the actual Squads CPI path. Secondary deliverable: integration notes, frozen-file change requests and pinned evidence. No shared-machine lease, server port or paid service is required. No live process is intentionally left running.

Dependencies: F-02 contracts and F-07 testkit are present. VEN-03's read area is separate; this task owns only `packages/venue-percolator/src/write/**`. Public entrypoints are re-exported by the pre-existing package index. No manifest, lockfile, gate or sibling source is edited.

The mainnet snapshot permits a matcher open and refuses its close with 600. Retrying the same approved close after changing only local BTC `adlShort` succeeds. Bilateral CLOSE must use the smaller of both portfolios' capacities: the vault's ADL-adjusted capacity is 101 atoms while the counterparty can close 100. A frozen 100-atom control established the cause before the builder changed. Permissionless settlement follows a bilateral close before the exact-capital exit proposal.

Evidence lives in `proof/evidence.json` and its referenced logs, with SHA-256 hashes and source-input pins. Reuse those runs for unchanged source inputs. The hashes are checked by a script; logs are inspected only after a failing summary.

Next executable integration step: contracts owner applies `CHANGE-REQUEST.md`; gate owners produce G-P0b/G-P1 files, then VEN-04b can use the bilateral factory and required outer counterparty signer. The adapter stays read-only in bilateral status until those files are integrated. Real-network behavior is unverified here and is settled by G-P1/VEN-04b, not the local acceptance.
