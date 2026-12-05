# VEN-07 integration and contract change requests

1. **Frozen vector output label (`contract-cr`)**:
   Apply the `contract-cr` label when integrating `packages/vectors/out/decode-phoenix/{ix.json,withdraw-approval.json,manifest.json}`. `OWNERS.md` assigns `packages/vectors/out/decode-phoenix/**` to `VEN-07`, and `scripts/guards/check-frozen` requires `contract-cr` for additions under `packages/vectors/out/`. No existing vector, contract, manifest, or lockfile was changed.

2. **Optional `@ellipsis-labs/rise@0.12.1` devDependency**:
   `@ellipsis-labs/rise@0.12.1` is not in the root `package-lock.json` or workspace manifests (both frozen outside `VEN-07`). Instruction byte parity is verified offline against `packages/vectors/src/decode-phoenix/fixtures/sdk-oracle-0.12.1.json`, generated with `@ellipsis-labs/rise@0.12.1`. If CI should regenerate the oracle fixture directly without a temporary install, add `"@ellipsis-labs/rise": "0.12.1"` as a `devDependency` of `@opensquadron/vectors` (and `@opensquadron/venue-phoenix` if desired) in the next checkpoint lockfile batch.

3. **Core decoder integration (`packages/decode`)**:
   When Phoenix joins the signing-path `DecoderRegistry` (`packages/decode/src/core/builtins.ts`), wire `decodePhoenixInstructions` (or `decodePhoenixInstruction`) so Phoenix's `[Approve(PHOENIX_EMBER_STATE), WithdrawFunds, EmberWithdraw]` withdrawal triple decodes cleanly as `perp.collateral withdraw` without `TOKEN_DELEGATE_OR_CLOSE`, while any other SPL delegate or non-Phoenix approval continues to raise `TOKEN_DELEGATE_OR_CLOSE`.

4. **Gate status case normalization (`packages/venues/src/gates.ts`)**:
   `proof/gates/x1b.json` records `"status": "PASS"` (uppercase) whereas `packages/venues/src/gates.ts` checks lowercase `'pass' | 'fail' | 'skipped'`. Align casing in `packages/venues` or the gate summary before enabling live Phoenix trading through `createVenueRegistry`.
