# Core decode vectors

`packages/vectors/out/decode-core/` is the offline `vectors-decode-v1` corpus.
It contains 95 instruction-to-action cases across six files. Instruction bytes
and ordered account metas come from the installed official clients, whose exact
versions are pinned in `manifest.json`. Expected contract actions are authored in
`cases.ts` from each builder's stated parameters. No OpenSquadron decoder is
imported by generation or vector tests.

| File | Cases | Coverage |
| --- | ---: | --- |
| `system.json` | 12 | Transfer, transfer with seed, account creation, assign, allocate, seeded variants |
| `token.json` | 29 | Transfer and checked transfer, delegate approval, authority replacement/removal, account close and initialization |
| `token-2022.json` | 29 | The same base instructions targeting Token-2022 |
| `ata.json` | 8 | Create and idempotent create, both token programs, off-curve vault owner, with/without symbol metadata |
| `compute-budget.json` | 8 | Unit limits, heap frame sizes, exact u64 unit prices |
| `memo.json` | 9 | Current and two legacy deployments, empty text, UTF-8, ordered signers |

Each file contains `{ format, family, cases }`. Each case has a stable `name`,
`input: { builder, params, context, instruction }` and an `expected` action array.
`instruction` is the contracts `Ix` shape: `programId`, ordered `keys` and
`dataB64`. No instruction, transaction or account signature is generated.
Public addresses are hashes of labels; no keypair exists for them.

`context.assets` maps mint addresses to contract `AssetRef`s;
`context.tokenAccounts` maps token account addresses to their asset metadata.
Consumers convert these JSON records to their own lookup structures before
decoding. Unchecked transfers need token-account metadata; checked transfers
also include cases that obtain mint and decimals directly from the instruction.
These are fixed test inputs, not authority for any signing-path account read.

All monetary parameters are decimal integer strings, including values above
2^53 and u64 max. Expected transfer amounts are explicit decimal strings at
0, 6, 9 and 18 decimal places. Tests check those amounts against raw u64 bytes
using integer arithmetic. The legacy web3.js account-creation API requires a
number for rent: only its client call receives a checked safe integer, with no
arithmetic on that value. Every stored input and expected amount stays a string;
an unrepresentable rent is rejected. No risk helper or decoder computes expected
money. Approve amounts and authority-type parameters remain in the inputs;
the frozen `token.authority` contract does not expose those fields in its action.
These vectors assert actions, not risk flags or execution success.

Run from the repository root:

```sh
node packages/vectors/src/decode-core/generate.ts
node packages/vectors/src/decode-core/generate.ts --check
npm -w @opensquadron/vectors test
npm run typecheck
```

The generator prints one summary line. `--check` compares file hashes without
writing. The manifest pins every output's SHA-256 and case count and the generator
source hashes. Tests also enforce the contracts schemas, canonical JSON, client
replay, coverage, precision, signer metas and derived ATA addresses.
Adding this set does not change the existing squads generator or its outputs.
Integration requires the `contract-cr` label: the repository's frozen-file guard
applies to newly generated `packages/vectors/out/` files as well as edits.

## Memo decoder change request

The pinned `@solana/spl-memo` 0.3.1 builder targets
`Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH`, as does the
[official client source](https://github.com/solana-program/memo/blob/main/clients/js-legacy/src/index.ts).
The corpus retains that target for `current_*`. For `v1_*` and `v2_*`, the same
official builder supplies UTF-8 bytes and signer metas and the explicit
`params.programId` selects the older deployment; no instruction bytes are patched.

DEC-01 currently recognizes only the two older program IDs. The action comparison
in `proof/consumer.json` matches 92 of 95 vectors; `memo.json/current_empty`,
`memo.json/current_treasury` and `memo.json/current_unicode` produce `unknown`.
Requested change: register the current official program ID in
`packages/decode/src/core/describe/misc.ts` and run all 95 vectors through
`decodeInstruction`, converting context records to maps, then compare `.actions`
with `expected`. That file is outside F-05 ownership and was not edited.
The independent corpus and schema acceptance remain green. No live or keyed
check is needed for this task.
