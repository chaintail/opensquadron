# F-10 handoff

Primary deliverable: independent Jupiter request decode vectors for the
SOL/BTC/ETH short-open, full-close and partial-close matrix. It depends only
on F-02 contracts and the already recorded published IDL. All nine required
cases and three exact-integer boundary cases are implemented.

Secondary deliverable: consumer format, provenance, reproduction and full-close
sentinel documentation in README.md. This is complete.

No VM lease, network port, API key or funded account is needed. No background
process or shared resource is held. No live transaction was sent. No remote
or push is permitted by the task brief.

The first generation control isolated an overlong authority seed; it was
shortened below Solana's 32-byte limit. The first test run exposed two test
instrument issues: BN's internal word allocation differs after decoding, and
Anchor Program camel-cases enum names while the raw coder preserves IDL case.
Tests now compare decimal BN values and supply the Program's normalized enum.
Unchanged Squads vectors passed both control runs.

Acceptance passed: `npm -w @opensquadron/vectors test` (12/12 tests), root
`npm run typecheck`, byte-stable regeneration, and a direct existing-decoder
comparison (12/12 cases). Five scoped guards pass with `contract-cr` supplied
for the frozen outputs. Scoped evidence is in `proof/verification.json`.
Reproduce corpus hashes with the explicit generator `--check` command in
README.md. Integration must apply the `contract-cr` label.

The full repository guard remains red on three unchanged CoinGecko files;
an unchanged-HEAD control with zero changed files reproduces all three
`TEXT_FORBIDDEN_COPY` findings. CHANGE-REQUEST.md names the repair request.
This is outside F-10 ownership and does not invalidate the vector acceptance.
No implementation work remains in F-10. The next executable step is integration
of the local commit with the frozen-vector label, plus the owner's independent
CoinGecko copy cleanup. Do not push from this worktree.
