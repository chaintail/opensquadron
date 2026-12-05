# QA-02b differential decode harness (Swift vs TypeScript & Kotlin)

Compares canonical JSON output from the Swift `ChainCore` decoders (`apps/ios/ChainCore/Sources/Decode/**`) against the TypeScript and Kotlin differential oracle (`tools/proof/diff/corpus/ts-hashes.json`) across all 713 cases:

- 95 committed `decode-core` vectors (`packages/vectors/out/decode-core/*.json`)
- 12 committed `decode-jupiter` vectors (`packages/vectors/out/decode-jupiter/ix.json`)
- 46 committed `decode-phoenix` vectors (40 single in `packages/vectors/out/decode-phoenix/ix.json`, 6 sequences in `packages/vectors/out/decode-phoenix/withdraw-approval.json`)
- 10 committed `squads/message.json` stored-message cases (5 vectors in Borsh and compact encodings)
- 550 deterministic generated Squads v4 stored messages (`tools/proof/diff/corpus/generated-500.json`, 275 Borsh and 275 compact: 500 baseline plus 50 `FIX-DIV` divergence-closure cases)

For each of the 713 cases, Swift emits and hashes the same RFC-8259 canonical JSON record containing `resolvedInstructions` (or `decompileRejected: true` for rejected stored messages), `actions`, `flags`, and rendered wording `descriptions`, printing one `QA02B-SWIFT-DIFF` digest line into the iOS gate log.

## Layout

- `swift/DifferentialDecodeTests.swift`: Swift differential test source modeled on `tools/proof/diff/kotlin/src/test/kotlin/opensquadron/proof/diff/DifferentialDecodeTest.kt`.
- `apps/ios/ChainCore/Sources/Decode/Tests/DifferentialDecodeTests.swift`: synced copy executed automatically inside `ChainCoreDecodeTests` by `ops/dev-mac/ios-gate.sh`.
- `apps/ios/ChainCore/Sources/Decode/Tests/DifferentialCorpusData.swift`: SHA-256-verified raw-deflate copy of `tools/proof/diff/corpus/generated-500.json` and `ts-hashes.json` used as a fallback while `ops/dev-mac/ios-gate.sh` excludes `/tools/proof/diff/**` from rsync.
- `swift-runner.ts`, `run.mjs`, `diff-swift.test.ts`: corpus sync, gate-log digest parser, report writer (`proof/diff/ios.json`), and offline verification tests.

## Commands

Run the offline checks and unit tests from the repository root:

```sh
node tools/proof/diff-swift/run.mjs
node --test tools/proof/diff-swift/diff-swift.test.ts
node node_modules/typescript/bin/tsc -p tools/proof/diff-swift/tsconfig.json
```

Regenerate the synced Swift test and embedded corpus fallback:

```sh
node tools/proof/diff-swift/run.mjs --sync-corpus
```

Run the iOS gate on `dev-mac`:

```sh
ops/dev-mac/ios-gate.sh /home/claude/code/opensquadron-wt/QA-02b QA-02b
```

Update `proof/diff/ios.json` from the `QA02B-SWIFT-DIFF` digest line and `IOS-GATE` line:

```sh
node tools/proof/diff-swift/run.mjs --swift-digest "<QA02B-SWIFT-DIFF line>" --gate-line "<IOS-GATE line>" --write-report
```
