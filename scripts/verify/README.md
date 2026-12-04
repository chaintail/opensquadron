# Verification

Run with Node 24 after `npm ci`:

```sh
node scripts/verify.mjs --offline
node scripts/verify.mjs
node scripts/verify.mjs --live-only --rpc https://api.mainnet-beta.solana.com
node --test scripts/verify/*.test.mjs
```

`npm run verify -- --offline` runs the same entry point through the root manifest.
No workspace manifest or dependency change is required.

Offline verification runs the verifier tests, workspace tests, root typecheck,
available repository guards, committed vector manifest hashes and case counts,
and every JSON file under `proof/`. It performs no RPC requests. The vectors'
workspace tests also reproduce the SDK-generated corpus without changing it.
The verifier runs from its repository root regardless of the caller's directory.

F-08 guards are discovered directly under `scripts/guards/`: `check-*`,
`text-gate` and `secret-scan`, optionally ending in `.mjs`, `.js`, `.ts` or `.sh`.
They receive the caller's environment, including any CI comparison context.
Ownership additionally receives `--whole-tree`, checking all inspected paths
against `OWNERS.md` without requiring a task id. Per-task diff permissions remain
available through direct guard invocation with trusted task metadata.
Absent guard categories are recorded as skipped in the receipt and summary;
their absence does not stop a wave-1 fresh clone. A present guard's failure fails
verification. Required categories are ownership, frozen files, boundaries, text
and secrets. Guards are never replaced by weaker copies in this task.

Gate files currently have heterogeneous HTTP, chain and local-run shapes, with
no shared contract. Each must be a nonempty JSON object. All gate files are
hashed, and any transaction assertions inside them are checked like other proof
files. A recorded gate refusal remains a refusal: parsing a gate file does not
assert that its venue or release passed. Release eligibility is decided by the
gate consumer. Local simulation results do not establish mainnet finality.

Transaction evidence uses annotated records, nested anywhere in a proof file:

```json
{
  "signatures": [
    {
      "signature": "<64-byte base58 transaction signature>",
      "programId": "<32-byte base58 instruction program>",
      "signer": "<32-byte base58 required outer signer>",
      "expectedError": null
    },
    {
      "signature": "<64-byte base58 failed transaction signature>",
      "programId": "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf",
      "signer": "<32-byte base58 required outer signer>",
      "expectedError": { "InstructionError": [0, { "Custom": 6000 }] },
      "expectedErrorName": "Unauthorized"
    }
  ]
}
```

Angle-bracket values above describe required fields. Error code 6000 is test
transport data, not an assertion about the deployed Squads error numbering.
Use the transaction's actual RPC error object in real evidence. `expectedError`
is mandatory, including explicit `null` for success. Failure objects are compared
structurally in full against both status and transaction metadata; a wildcard
such as `true` is rejected. An optional `expectedErrorName` also requires the exact
Anchor error name in logs while the expected program is active.

`sig`, `fillSig`, `refundSig`, `executeSignature` and underscore suffix variants
are also recognized, each with its own sibling expectations. Bare signature
strings, including arrays and signatures under arbitrary labels, fail rather
than being skipped. A null optional signature asserts no transaction. Existing
application contract types are imported by package name; these annotations are
the verifier's file input format, not a replacement application contract.

Default verification runs the offline checks followed by chain checks. Live
verification uses `getSignatureStatuses` with `searchTransactionHistory: true`
and `getTransaction` at `finalized`, supporting version 0. It requires matching
transaction ID, slot, expected error, required signer and a top-level or inner
instruction targeting the expected program. An account merely present in the
message does not satisfy the program assertion; a vault PDA is not an outer
signer. Loaded addresses are resolved in writable/readonly order for compiled
instruction responses. Missing, unfinalized or pruned transactions fail.
Every annotation is checked, even when signatures are repeated or another
assertion fails. Zero transaction evidence fails live verification.

Use `--proof-dir <directory>` for a particular evidence tree; the default is all
of `proof/`. Use `--rpc <url>` or `SOLANA_RPC_URL` to choose an endpoint. The
default is the public mainnet endpoint. Requests have a 15-second timeout, use
no retry loop and cannot invoke a write method. No key is read or transaction
submitted. RPC transport errors fail verification. Receipts record only the
endpoint origin, not URL credentials or query parameters.

Each invocation emits one PASS/FAIL line with check counts, skipped categories,
signature count, receipt SHA-256, duration and receipt path. The default receipt
is outside the checkout under the system temporary directory. `--receipt <path>`
sets a durable destination. Receipts contain the source HEAD, proof/vector file
hashes, per-signature results and command-log paths with hashes. The script
compares the saved receipt hash with the bytes it wrote. A failing command's
full output stays in its log; inspect only the first error and nearby lines.

The CLI acceptance test replaces `fetch` in a child process with a fixed
read-only transport. It verifies exit 0 for a finalized expected refusal and
exit 1 for a deliberately wrong signature. It opens no port and needs no live
transaction or network access. This proves verifier behavior, not a mainnet
receipt. To recheck actual evidence, run live mode against the public RPC.

The committed receipts in [`evidence/acceptance.json`](evidence/acceptance.json)
record a clean-clone offline run and two public mainnet read-only checks: a
finalized failed Squads transaction accepted with its exact error, and an absent
signature rejected. The source hash inventory pins the implementation tested.
Those historical receipts predate the root npm entry and the FIX-GUARDS changes;
use a fresh offline receipt to assess the current checkout.
