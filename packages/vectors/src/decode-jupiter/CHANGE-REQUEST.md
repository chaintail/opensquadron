# Generated-vector integration label

Request: apply `contract-cr` when integrating F-10's new files under
`packages/vectors/out/decode-jupiter/`. These outputs are explicitly assigned
to F-10 in the task graph, and the frozen-file guard requires that label for
all generated vector additions.

This adds the independent Jupiter Perps decode corpus and its hash manifest.
No existing vector, contract, workspace manifest, lockfile, package export or
dependency is changed. Consumers read `ix.json` as documented in README.md.

Separate baseline repair request to the CoinGecko owner: the repository-wide
text guard reports `TEXT_FORBIDDEN_COPY` for the unchanged
`packages/market/src/coingecko/README.md`, `index.ts` and `smoke.ts`. Running
all guards against the unchanged HEAD with zero changed files reproduces the
same three findings. F-10's affected-file text guard passes. Those paths are
outside this task's ownership and were left untouched.
