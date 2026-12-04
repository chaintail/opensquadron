# VEN-03 handoff

Primary: the Percolator reader unblocks VEN-04 and venue consumers. Secondary:
offline CLI parity and read-only probe evidence. No VM lease, service, background
process, funded key or paid API is used.

Implementation and offline acceptance are complete; the acceptance command and
hash verifier are in README.md. The pinned CLI is dc6bdde, with Apache-2.0
LICENSE, NOTICE and original source hashes. Work stays on task/VEN-03 and only
VEN-03 paths are changed. The brief authorizes a local commit, no remote/push.

Remaining dependency: the contracts owner must add the risk workspace runtime
dependency to the frozen manifest/lockfile. Next executable step: integrate that
change request, then compose with VEN-04. Deployment/readiness checks remain
VEN-04's responsibility. The final public mainnet probe passed both market reads and LP owner discovery
after an earlier 429. Its read-only probe can be rerun separately. The local offline receipt is not a
live trading or independent signing-path review claim.

The repository text gate reports three pre-existing CoinGecko provider-tier
findings. The baseline control and VEN-03 copy check are recorded separately.
This is an additional integration change request for the market/guard owners.
