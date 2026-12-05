# QA-02 differential decode harness (TypeScript vs Kotlin)

Compares canonical JSON output from the TypeScript decoders (`@opensquadron/decode`, `@opensquadron/venue-jupiter`, and `@opensquadron/venue-phoenix`) and the Kotlin `chaincore` decoders (`opensquadron.chaincore.decode.core` and `opensquadron.chaincore.decode.phoenix`) across:

- 95 committed `decode-core` vectors (`packages/vectors/out/decode-core/*.json`)
- 12 committed `decode-jupiter` vectors (`packages/vectors/out/decode-jupiter/ix.json`)
- 46 committed `decode-phoenix` vectors (40 single in `packages/vectors/out/decode-phoenix/ix.json`, 6 sequences in `packages/vectors/out/decode-phoenix/withdraw-approval.json`)
- 5 committed `squads/message.json` stored-message vectors in both Borsh and compact encodings (10 cases)
- 550 deterministic generated Squads v4 stored messages (`corpus/generated-500.json`, 275 Borsh and 275 compact): 500 baseline messages plus 50 `FIX-DIV` divergence-closure cases covering System, SPL Token, Token-2022, ATA, ComputeBudget, all three Memo programs, Jupiter Perps open/full-close/partial-close (short and long across SOL/BTC/ETH), System Nonce ops (DIV-06), BPF Upgradeable Loader / Stake / Vote authority warnings (DIV-07), trailing-byte and seed/account-count/SetAuthority fail-closed checks (DIV-01..DIV-04), duplicate static/LUT rejection (DIV-05), unregistered programs, multi-instruction bundles, ephemeral signers, and 0/1/2 address lookup tables (including lookup-loaded program IDs).

For each of the 713 cases, both runtimes emit and hash the same canonical JSON record containing `resolvedInstructions` (or `decompileRejected: true` for rejected stored messages), `actions`, `flags`, and rendered wording `descriptions`.

## Commands

Run the TypeScript differential check and unit tests offline from the repository root:

```sh
node tools/proof/diff/run.mjs
node --test tools/proof/diff/diff.test.ts
node node_modules/typescript/bin/tsc -p tools/proof/diff/tsconfig.json
```

Regenerate the deterministic 500-message corpus and TypeScript hash manifest:

```sh
node tools/proof/diff/run.mjs --write-corpus
```

Run the Android gate on `run-box`:

```sh
ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/QA-02 QA-02
```

Once `A-00` wires `tools/proof/diff/**` into the Android gate, compare the gate log's `QA02-KOTLIN-DIFF` hash line directly against TypeScript and update `proof/diff/android.json`:

```sh
node tools/proof/diff/run.mjs --kotlin-log <gate-log-path> --gate-line "<ANDROID-GATE line>" --write-report
```

## Status

All `A-00` wiring requests, `DIV-01`..`DIV-07` static-audit divergences, and the 46 `decode-phoenix` vectors are covered by the 713-case differential corpus.
