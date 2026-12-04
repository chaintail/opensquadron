# @opensquadron/txcheck

The last check before a key signs. `verifyPrepared` applies the rule of PLAN section 3.3 to any `PreparedTx`. `assertProposalOnly` is the guard every agent transaction passes before the agent's Initiate-only key signs it. Both read only the transaction bytes and what the caller knows. They make no network call and trust nothing the transaction says about itself.

Written fresh from the Solana message format and the Squads v4 source at `3a39735`. Nothing is copied from tx-guard: `docs/decisions/owner.json` has `reuse.signedOff: false`.

## Use

```ts
import { verifyPrepared, assertProposalOnly } from "@opensquadron/txcheck";

const r = verifyPrepared(prepared, connectedKey, { expect: { multisig, transactionIndex } });
if (!r.ok) show(r.refusal); // { code, message, instruction?, detail? }
else openWallet(r.tx.bytes);

// agent runner, immediately before the agent key signs
assertProposalOnly(prepared, agentKey); // throws TxRefusedError
```

Pass `expect` with what the device knows on its own: the multisig from its route, and the index from its two-endpoint read. A `PreparedTx` from a server names its own multisig and index, so without `expect` those two fields are only checked against the bytes, not against the device's own reading. `verifyPrepared` and `checkProposalOnly` never throw: an error they did not foresee becomes a `malformed` refusal. `assertPrepared` and `assertProposalOnly` throw `TxRefusedError`.

## The rule

1. **Bytes.** Standard base64; at most 1,232 bytes; a legacy or v0 message; nothing after the message; compact lengths in their shortest form; no duplicate keys; indexes in range. The parsed transaction must re-encode to the input byte for byte. web3.js `VersionedTransaction` must also read and re-encode it identically.
2. **Keys.** The fee payer is the connected key. It is also the only required signer, except in `squadron.create`, where the create key of `multisig_create_v2` may co-sign. Only the create key's slot may arrive signed.
3. **Allow-list per purpose.** Allowed: ComputeBudget, plus the Squads instructions of the purpose in this order:

   | Purpose | Squads instructions |
   |---|---|
   | `squadron.create` | `multisig_create_v2` (no config authority) |
   | `proposal.create` | one of `vault_transaction_create`, `vault_transaction_create_from_buffer`, `config_transaction_create`; then `proposal_create`; then `proposal_approve` |
   | `proposal.vote` | one of `proposal_approve`, `proposal_reject`, `proposal_cancel_v2`; after an approval only, `vault_transaction_execute` or `config_transaction_execute` |
   | `proposal.execute` | `vault_transaction_execute` or `config_transaction_execute` |
   | `buffer.step` | `transaction_buffer_create` or `transaction_buffer_extend` |
   | `accounts.close` | `vault_transaction_accounts_close`, `config_transaction_accounts_close` or `transaction_buffer_close` |

   Programs declared in `preludePrograms` may run before an execute, and only before it. They may not name any signer, and Squads, ComputeBudget and System cannot be declared as preludes. Lookup tables are accepted only in a transaction that holds `vault_transaction_execute`.
4. **Re-derivation.** Each Squads account is derived on the device and compared: the multisig (from the create key on creation), transaction, proposal, transaction buffer and program config. The member, creator, rent payer and buffer creator must be the connected key. The System program must be the System program. Every instruction's data must decode exactly. An execute may not pass any signer among its remaining accounts. A proposed vault message may only need signatures from the vault and its ephemeral signers.
5. **Declarations.** `feePayer`, `requiredSigners`, `squadsInstructions`, `computeUnitLimit` and `heapBytes` must match the bytes. The worst-case priority fee may not exceed `maxPriorityFeeLamports` (default 5,000,000 lamports). Without a limit instruction, that worst case is the default compute allowance.

`assertProposalOnly` classifies every instruction from the bytes first. Any vote (approve, reject, cancel) gets `agentVoteForbidden`, any execute or spending-limit use gets `agentExecuteForbidden`, and any config or creation instruction gets `agentConfigForbidden`. Any other program gets `agentInstructionForbidden`. This happens even when the transaction declares those instructions honestly. Only `proposal.create` and `buffer.step` are agent purposes. Then the full rule runs with the agent key as the connected key. Last, the proposed vault message may not name the Squads program.

Every refusal code is listed in `TX_REFUSAL_CODES`, with its sentence in `TX_REFUSAL_MESSAGES`.

## What this package does not see

- The contents of lookup tables and of the proposal accounts. The signing flow reads those through `readVerified` and decodes them with `decode`. That includes the inner message of a proposal before an approval or an execute.
- A vault message assembled across buffer chunks. The agent guard decodes a buffer written in one chunk and scans the other chunks for the Squads program id. A message split across chunks is checked when the vault transaction is read back from chain.
- A program id that a vault message loads from a lookup table, when the agent guard looks for inner Squads calls.
- Whether the create key's pre-applied signature is valid. The network rejects an invalid one.
- Unchecked: whether every venue prelude runs without naming the payer. The venue write tasks settle it by passing their prelude transactions through `verifyPrepared` (VEN-02 for Jupiter, VEN-04 for Percolator).

## Tests

```
npm -w @opensquadron/txcheck test
npm -w @opensquadron/txcheck run typecheck
```

- `test/vectors.test.ts` checks parity with the committed Squads vectors: discriminators, PDAs, byte-exact re-encoding of every transaction vector, and compact vault messages. It also checks that the approve, execute and create vectors pass `verifyPrepared`.
- `test/verify.test.ts` and `test/guard.test.ts` hold one test per refusal. Their transactions are built with `@sqds/multisig` and web3.js, never with this package's encoders.
- `test/acceptance.test.ts` covers the SQ-08 acceptance. An extra instruction, a wrong PDA, a wrong fee payer, trailing bytes, a vote and a config create in an agent transaction are each refused, with six distinct codes.
