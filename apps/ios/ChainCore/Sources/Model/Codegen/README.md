# ChainCore Swift contract models

Run from the repository root with Node 24:

```sh
node apps/ios/ChainCore/Sources/Model/Codegen/generate.mjs
node apps/ios/ChainCore/Sources/Model/Codegen/generate.mjs --check
node --test apps/ios/ChainCore/Sources/Model/Codegen/generate.test.mjs
node apps/ios/ChainCore/Sources/Model/Codegen/verify-source.mjs
```

The Swift generator imports `loadCore(packageRoot)` from
`packages/contracts/codegen/schema.mjs`, the shared language-neutral core schema graph,
and emits deterministic Swift 5.9+ sources strictly inside
`apps/ios/ChainCore/Sources/Model/`:

- `GeneratedModels.swift`: all 112 core contract declarations (`Exact`, `U64`, `Address`,
  `Sig`, `AssetMint`, string-backed enums, discriminated union enums and variant structs,
  `DecodedActionV13`, and object structs with explicit required-nullable vs optional
  `Codable` conformance). No `Double` or `Float` appears anywhere in the module.
- `GeneratedCoreSchema.swift`: compact embedded JSON definitions from
  `packages/contracts/schema/core/core.schema.json` so `ContractJson` validates wire
  schemas without requiring `Bundle.module` or runtime filesystem resources.
- `CoreFixtureLoader.swift`: typed loader (`CoreFixtureLoader` and `CoreFixtureSet`) that
  checks `index.json` against the committed index and accepts caller-supplied `Data`,
  `String`, or directory access without bundling fixture payloads in `ChainCore`.
- `Tests/GeneratedFixtureTests.swift`: XCTest verifying every indexed core fixture decodes
  through `CoreFixtureLoader` and round-trips structurally via `JSONValue`.

Handwritten runtime and tests in this folder:

- `JSONValue.swift`: strict RFC 8259 parser, deterministic serializer, and `Codable`
  exact-lexeme JSON tree.
- `ContractJson.swift`: core schema validator (`ContractJson.validate` / `decode` /
  `encodeToValue`) and ECMA-262 anchor-safe pattern helper (`ContractValidation`).
- `Tests/ContractModelsTests.swift`: XCTest coverage for exact decimals, unsigned integer
  strings, `AssetMint`, required-nullable vs optional fields, all 14 `DecodedAction` kinds,
  `DecodedActionV13`, `Settlement`, `PerpMinimum`, `ConfigAction`, `VerifiedRead` endpoint
  arity and safe slot bounds, open JSON-RPC payloads, URI validation, strict JSON parsing,
  and fail-closed index/unknown-field checks.

On macOS with Swift 5.9+:

```sh
apps/ios/ci/test.sh
```
