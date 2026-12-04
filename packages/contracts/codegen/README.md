# Native contract generation

Run from the repository root with Node 24:

```sh
node packages/contracts/codegen/generate.mjs
node packages/contracts/codegen/generate.mjs --check
npm -w @opensquadron/contracts test
node packages/contracts/codegen/verify-source.mjs
```

The generator reads the committed `schema/core/*.json` and `fixtures/core/index.json`.
It writes only declared outputs in `apps/android/chaincore/model/`. `--check` compares
bytes without writing, catches missing and obsolete outputs, and exits 1 on drift.
Obsolete generated files require explicit removal; handwritten files are never pruned.
`generated-manifest.json` pins schema, generator and output SHA-256 hashes. No time,
absolute path, network access, chain read or key enters generation.

`schema.mjs` exports `loadCore(packageRoot)`, a language-neutral graph of references,
objects, required fields, nullable unions, literals, enums, arrays, tuples, maps and
constraints. `kotlin.mjs` consumes that graph through `kotlinFiles(graph)`. I-10 can
import the graph for its Swift emitter and use the same fixture list; it must keep
Swift output under its own ownership. Unsupported schema keywords and unresolved
references stop generation.

All 98 core names have Kotlin declarations. `Exact`, `U64`, `Address`, `Sig` and
`AssetMint` are serializable string value classes. Integer metadata uses `Long`.
Enums carry their wire names; discriminated unions use sealed interfaces with one
class per wire variant. Nested string unions also use string value classes.
Heterogeneous JSON-RPC IDs and open payloads remain `JsonElement`. The serializer
for optional open payloads distinguishes an absent field from a present JSON null.

`ContractJson.decode<T>(shape, text)` validates the committed schema resource before
decoding. It checks required/unknown fields, nullability, variants, enums, patterns,
integer bounds, array lengths, map keys and URI fields. It is deliberately scoped
to the core schema dialect used here. It does not replace domain refinements or
the on-device, two-endpoint signing checks. Direct use of the underlying codec
bypasses schema validation. Optional nullable typed fields canonicalize missing
and explicit null to Kotlin null; required nullable fields have no default.

The content serializers use the pinned library's
[content polymorphism API](https://github.com/Kotlin/kotlinx.serialization/blob/v1.8.1/formats/json/commonMain/src/kotlinx/serialization/json/JsonContentPolymorphicSerializer.kt).
Each variant keeps its existing `kind`, `op` or `state` field; serialization adds
no additional discriminator.

`CoreFixtureLoader(readText)` accepts caller-provided file or asset access, checks
the fixture index and returns typed records. It bundles no fixture payloads in the
release library. Generated JVM tests decode and structurally round-trip every
indexed fixture. Additional JVM tests cover exact strings, variants, nullable
fields, endpoint arity, enum failures, unknown fields and JSON-RPC payloads.

The existing chaincore Gradle file already includes model production sources,
resources and tests, Kotlin serialization 2.1.21 and JSON serialization 1.8.1. Its
existing GitHub-hosted workflow runs `check`; no build or workflow edit is needed
to compile this folder and execute its tests. Nothing was compiled on this host.
CI must run:

```sh
node packages/contracts/codegen/generate.mjs --check
gradle --no-daemon --console=plain --project-dir apps/android/chaincore check
```

Change requests outside F-02b ownership:

- Contracts manifest owner: add `"codegen": "node codegen/generate.mjs"` to
  `packages/contracts/package.json`. The required
  `npm -w @opensquadron/contracts run codegen -- --check` command currently fails
  because that frozen manifest has no `codegen` script. The direct command passes.
- CI owner: include `packages/contracts/codegen/**` and
  `packages/contracts/schema/core/**` in chaincore path triggers, and run the
  generation check before Gradle when setting up npm in that job. Existing triggers
  already cover the generated model files and all core fixtures.

Contract codegen is explicitly owned by F-02b, but the generic frozen-file guard
also covers it. The integration steward must apply `contract-cr` for the merge;
no schema, workspace manifest or lockfile was changed here.
