# Squads vectors v1

The five JSON vector files in `packages/vectors/out/squads/` are generated offline
by `@sqds/multisig` 2.1.4 and the Solana web3.js client. No OpenSquadron encoder or
decoder contributes expected bytes. The manifest pins the oracle version, hashes
both installed SDK entry points, and records each file's SHA-256 and case count.
Generation is deterministic and uses no RPC connection, wallet or private key.

From the repository root:

```sh
node packages/vectors/src/squads/generate.ts
node packages/vectors/src/squads/generate.ts --check
npm -w @opensquadron/vectors test
npm -w @opensquadron/vectors run typecheck
```

The CLI prints one summary with the case count, manifest hash and receipt path.
`--check` compares fresh SDK output against committed bytes without writing.
Tests fail on missing files, changed bytes, missing cases or incorrect hashes.

The foundation package currently has no `gen` script. The requested change to
`packages/vectors/package.json` is:

```json
"gen": "node src/squads/generate.ts"
```

That manifest is frozen and outside F-03 ownership, so the change belongs to its
owner. Once applied, the planned acceptance command is:

```sh
npm -w @opensquadron/vectors run gen && npm -w @opensquadron/vectors test
```

Each vector file has `format`, `generatedBy`, `programId` and `cases`. Every case
has a unique `name`, an `input` and an `expected` value. Public keys use Base58;
u64/i64 values use decimal strings even when small; byte fields use hex strings
or integer arrays. Array order is significant. There are no timestamps from the
generation host, balances from the network or user accounts.

| File | Inputs | Expected output |
| --- | --- | --- |
| `pda.json` | SDK derivation, named parameters, program ID, seed hex | Address and bump |
| `accounts.json` | Account type, address, owner, serialized account hex | Fields supplied to the SDK account serializer |
| `ix.json` | SDK builder, named accounts and arguments | Program ID, ordered metas, instruction hex, discriminator |
| `message.json` | Vault, blockhash, inner instructions, complete lookup tables | Compact SmallVec hex, stored Borsh hex, compiled message, resolved instructions |
| `tx.json` | Fee payer or creator, blockhash, instructions, tables and execute account bytes | Transaction version, unsigned wire hex, message hex, required signers and signature slots |

Buffer and cancel-v2 builders are present in the npm package's `generated`
exports. The SDK's higher-level `instructions` export omits buffer helpers; it
does not require vendoring. The buffer PDA uses web3.js with the seeds in the
Squads v4 source at `3a39735`,
`programs/squads_multisig_program/src/instructions/transaction_buffer_create.rs`.
The explicit seed bytes are included for independent native derivation.

Coverage includes index values beyond JavaScript's safe integer limit and the
u64 maximum, vault/ephemeral indices 0 and 255, all seven proposal statuses,
every config action, nullable rent collectors, all spending periods, optional
accounts, UTF-8 and empty memos, buffer creation/extension/closing, and rent
reclamation. The deprecated `multisig_create` and program-administration builders
are excluded because clients use `multisig_create_v2` and do not administer the
Squads program config.

Compact create-message lengths are u8/u16 SmallVec lengths. The account's stored
message uses normal Borsh u32 vector lengths. The cases include an instruction
with 260 data bytes, a program loaded from a table, two tables with writable and
readonly entries, and an ephemeral signer. Resolved instruction expectations come
from the original builder parameters. Loaded message indices use all tables'
writable addresses followed by all tables' readonly addresses. Execute remaining
metas instead use table accounts, static message accounts, then each table's
writable and readonly addresses in table order. Both orders are tested.

All transaction signature slots contain 64 zero bytes. Creation has both creator
and create-key slots; vault and ephemeral PDAs are inner signers but never outer
signers. The public signer inputs are on curve; no private keys are available.
These vectors prove serialization parity. They do not prove a transaction would
execute on chain, retain a partial signature in a wallet, or pass a device gate.

Consumers should load these committed files directly, assert their own output
against the expected bytes, and decode account/message bytes without importing
this generator. Kotlin, Swift and product TypeScript codecs remain independent
of the SDK oracle. A changed vector requires reviewing the source change and
the resulting bytes; tests never rewrite expected output.
