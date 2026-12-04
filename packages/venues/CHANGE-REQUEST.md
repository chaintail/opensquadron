# Live gate summary fields

Owners: G-J1, G-P1 and G-X1b.

Request: include a top-level `gate` id and `status` (`pass`, `fail` or `skipped`)
in the corresponding `proof/gates/j1.json`, `p1.json` and `x1b.json` result files.
Include a nonempty `reason` for a refusal or skipped run. Keep all detailed proof
records and verification requirements. This is the file envelope consumed by the
registry, documented in `README.md`; it adds no application contract or transaction
submission capability.

Those three live result files do not exist at the VEN-06 base. Until their owners
produce a passing record, their venues remain read-only. Existing simulation
evidence is intentionally insufficient. VEN-06 changes no files under `proof/gates`
and runs no live gate.

# Existing CoinGecko text-policy failures

Owner: MKT-01.

Request: remove prohibited product copy from
`packages/market/src/coingecko/README.md`, `index.ts` and `smoke.ts`.
`scripts/guards/all --base HEAD --head HEAD --task VEN-06` fails with these same
three `TEXT_FORBIDDEN_COPY` findings on the unchanged base, with zero changed files.
The VEN-06 ownership, frozen-file, boundary and secret checks pass independently.
The paired guard/control receipts are under this package's `proof/` directory.
