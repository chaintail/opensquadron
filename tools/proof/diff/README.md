# QA-02 differential decode harness (TypeScript vs Kotlin)

Compares canonical JSON output from the TypeScript decoders (`@opensquadron/decode` plus `@opensquadron/venue-jupiter`) and the Kotlin `chaincore` decoder (`opensquadron.chaincore.decode.core`) across:

- 95 committed `decode-core` vectors (`packages/vectors/out/decode-core/*.json`)
- 12 committed `decode-jupiter` vectors (`packages/vectors/out/decode-jupiter/ix.json`)
- 5 committed `squads/message.json` stored-message vectors in both Borsh and compact encodings (10 cases)
- 500 deterministic generated Squads v4 stored messages (`corpus/generated-500.json`, 250 Borsh and 250 compact) covering System, SPL Token, Token-2022, ATA, ComputeBudget, all three Memo programs, Jupiter Perps open/full-close/partial-close (short and long across SOL/BTC/ETH), unregistered programs, fail-closed tampered/malformed inputs, multi-instruction bundles, ephemeral signers, and 0/1/2 address lookup tables (including lookup-loaded program IDs).

For each of the 617 cases, both runtimes emit and hash the same canonical JSON record containing `resolvedInstructions` (for stored messages), `actions`, `flags`, and rendered wording `descriptions`.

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

## Change requests required outside QA-02 ownership

QA-02 owns only `tools/proof/diff/**` and `proof/diff/android.json`, so no files outside those paths were edited.

1. **`A-00` (`ops/run-box/android-gate.sh`, `apps/android/chaincore/build.gradle.kts`) — blocks Kotlin execution of the 500 generated messages:**
   - Add `--include='/tools/' --include='/tools/proof/' --include='/tools/proof/diff/***'` to `ops/run-box/android-gate.sh` so `run-box` receives `DifferentialDecodeTest.kt`, `corpus/generated-500.json`, and `corpus/ts-hashes.json`.
   - In `apps/android/chaincore/build.gradle.kts`, conditionally include `../../../tools/proof/diff/kotlin/src/test/kotlin` in `kotlin.sourceSets.test`, register `repositoryRoot.dir("tools/proof/diff/corpus")` as a `Test` task input when present, and log `QA02-KOTLIN-DIFF` stdout lines in `check`.
2. **`DEC-01` (`packages/decode/src/core/describe/{system,misc,reader}.ts`, `builtins.ts`, `message.ts`) — static-audit divergences:**
   - Reject trailing bytes on System and ComputeBudget instructions (`ByteReader.remaining === 0`), matching Kotlin `Cursor.end()`.
   - Restrict SPL Token / Token-2022 `SetAuthority` to base `authorityType` `0..3`, matching Kotlin `Builtins.kt`.
   - Enforce max 32-byte fatal UTF-8 seeds and require `ix.keys[1]` on System tags 9 and 10, matching Kotlin `Cursor.seed()` / `Builtins.kt`.
   - Reject duplicate static `accountKeys` and duplicate stored `addressTableLookups[].accountKey` in `decompileStoredMessage`, matching Kotlin `StoredMessages.kt`.
3. **`VEN-02` (`packages/venue-jupiter/src/write/decode.ts`) — static-audit divergence:**
   - Verify `mint === MINTS[symbol]` for `long` Jupiter requests (not only `mint === USDC` for `short`), matching Kotlin `JupiterRequests.kt`.
4. **`A-05` (`apps/android/chaincore/decode/core/src/main/kotlin/.../{Builtins,DecoderRegistry}.kt`) — static-audit divergences:**
   - Emit `NONCE_USE` danger flag for System Nonce instructions (tags 4, 5, 6, 7, 12) and align BPF Upgradeable Loader / Stake / Vote authority-change danger flags with TypeScript.
