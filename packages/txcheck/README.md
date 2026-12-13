# @opensquadron/txcheck

The last check before a key signs. `verifyPrepared` applies the rule of PLAN section 3.3 to any `PreparedTx`. `assertProposalOnly` is the guard every agent transaction passes before the agent's Initiate-only key signs it. Both read only the transaction bytes, what the person was shown, and what the device read itself. They make no network call and trust nothing the transaction says about itself.

Written fresh from the Solana message format and the Squads v4 source at `3a39735`. Nothing is copied from tx-guard: `docs/decisions/owner.json` has `reuse.signedOff: false`.

## Use

```ts
import { verifyPrepared, assertProposalOnly } from "@opensquadron/txcheck";

// what the person was shown: none of it from `prepared`
const intent = { action: "approve", multisig, vaultIndex: 0, transactionIndex, payloadHash };
const r = verifyPrepared(prepared, connectedKey, intent, { transactionAccount });
if (!r.ok) show(r.refusal); // { code, message, instruction?, detail? }
else openWallet(r.tx.bytes);

// agent runner, immediately before the agent key signs
assertProposalOnly(prepared, agentKey, agentIntent, { lookupTables }); // throws TxRefusedError
```

The intent (`SignIntent`, contracts v1.2) is required. It names the action the person chose, the multisig and vault from the device's route, the transaction index from its two-endpoint read, and the SHA-256 of the payload it rendered: the compact vault message, the Borsh `Vec<ConfigAction>`, or the `multisig_create_v2` arguments without the memo. Nothing in it may be copied from the `PreparedTx`. The options carry evidence the device read or built itself, and a check that needs an item it is not given refuses:

| Action | Evidence |
|---|---|
| `approve`, `reject`, `cancel`, `approveAndExecute`, `execute`, `close` | `transactionAccount`: the VaultTransaction or ConfigTransaction account at the index |
| `reject` or `cancel` on a Batch | `transactionAccount`: the complete 91-byte Batch at that index, read independently from both endpoints |
| `vault.create`, `vault.createAndApprove` from a buffer, `buffer.close` | `transactionBuffer`: the TransactionBuffer account |
| `buffer.write` | `vaultMessage`: the complete compact message the buffer will hold |
| agent guard, when a vault message loads from tables | `lookupTables`: the table contents by address |

`verifyPrepared` and `checkProposalOnly` never throw: an error they did not foresee becomes a `malformed` refusal. `assertPrepared` and `assertProposalOnly` throw `TxRefusedError`. A v1.1 call `(prepared, key, options)` is refused with `declarationMismatch`.

## The rule

1. **Bytes.** Standard base64; at most 1,232 bytes; a legacy or v0 message; nothing after the message; compact lengths in their shortest form; no duplicate keys or lookup table entries; indexes in range; every account used by an instruction. The parsed transaction must re-encode to the input byte for byte. web3.js `VersionedTransaction` must also read and re-encode it identically.
2. **Keys.** The fee payer is the connected key. It is also the only required signer, except in `squadron.create`, where the create key of `multisig_create_v2` may co-sign. Only the create key's slot may arrive signed.
3. **The action shown.** The purpose must be the action's purpose, and the Squads instructions must be exactly the action's, in order. Execute and close follow the kind of the transaction account.

   | Action | Squads instructions |
   |---|---|
   | `squadron.create` | `multisig_create_v2` (no config authority; `Pubkey::default()` counts as none) |
   | `vault.create` / `vault.createAndApprove` | `vault_transaction_create` or `vault_transaction_create_from_buffer`, `proposal_create` (not a draft) / and `proposal_approve` |
   | `config.create` / `config.createAndApprove` | `config_transaction_create`, `proposal_create` (not a draft) / and `proposal_approve` |
   | `buffer.write` | `transaction_buffer_create` or `transaction_buffer_extend` |
   | `approve`, `reject`, `cancel` | `proposal_approve`, `proposal_reject`, `proposal_cancel_v2` |
   | `approveAndExecute` | `proposal_approve`, then the execute |
   | `execute` | `vault_transaction_execute` or `config_transaction_execute` |
   | `close` / `buffer.close` | the transaction's accounts close / `transaction_buffer_close` |

   ComputeBudget instructions may appear anywhere. Prelude programs come only from `PRELUDE_PROGRAMS` in this package (Percolator core), never from the transaction. A prelude may run only before a `vault_transaction_execute`, never before a config execute, and may not name any signer. `preludePrograms` must list exactly the prelude programs present. Lookup tables are accepted only in a transaction that holds `vault_transaction_execute`.
4. **The payload shown.** The SHA-256 of the payload must equal the intent's `payloadHash`: the message a create carries, the complete buffer a buffer step belongs to (a first chunk must start it, a later chunk must occur in it, and the final hash and size must match), the buffer account a create from a buffer finalizes (complete, the connected key's, at the index derived, its own hash checked), or the message or actions stored in the transaction account a vote, execute or close acts on. The multisig, the vault index and the transaction index must match the intent wherever they appear.
5. **Re-derivation.** Each Squads account is derived on the device and compared: the multisig (from the create key on creation), transaction, proposal, transaction buffer and program config. The member, creator, rent payer and buffer creator must be the connected key. Every account the program writes must be writable. The System program must be the System program. Every instruction's data must decode exactly. An execute may not pass any signer among its remaining accounts. `config_transaction_execute` may omit its trailing optional accounts. A vault message, inline or buffered, is decoded in full, may not repeat a key, a table or a table entry, and may only need signatures from the vault and its ephemeral signers.
6. **Declarations.** `feePayer`, `requiredSigners`, `squadsInstructions` (item by item), `transactionIndex` (a u64 of at least 1), `computeUnitLimit` and `heapBytes` must be valid and match the bytes, and compute budget values must be ones the runtime accepts. The worst-case priority fee may not exceed `maxPriorityFeeLamports` (default 5,000,000 lamports). Without a limit instruction, that worst case is the default allowance, counted as the runtime does, compute budget instructions included.

`assertProposalOnly` classifies every instruction from the bytes first. Any vote (approve, reject, cancel) gets `agentVoteForbidden`, any execute or spending-limit use gets `agentExecuteForbidden`, and any config or creation instruction gets `agentConfigForbidden`. Any other program gets `agentInstructionForbidden`. This happens even when the transaction declares those instructions honestly. Only `proposal.create` and `buffer.step` are agent purposes, and `vault.create` and `buffer.write` agent actions. Then the full rule runs with the agent key as the connected key and the agent's intent. Last, the complete vault message (inline, from the buffer account, or the complete message a buffer step writes) is resolved through `lookupTables`, and no key in it may be the Squads program; a table the agent did not read refuses.

Every refusal code is listed in `TX_REFUSAL_CODES`, with its sentence in `TX_REFUSAL_MESSAGES`. The response to the review `review-txcheck-gemini.md` is in `REVIEW-RESPONSE.md`.

## Batch rejection and cancellation

Use `isBatchAccount` only for discriminator dispatch. `decodeBatchStopAccount` checks the
fixed layout from Squads v4 `3a39735`, including the transaction and vault bumps and an
execution count no larger than the item count. Empty or completed headers can be
displayed. The ordinary transaction decoder remains limited to vault and config accounts.

For a vote, show the reviewed member, multisig, exact index, vault and progress. The
intent hashes every byte of the reviewed header, including the creator, size and executed
count. This binds the local review to its evidence. The on-chain vote itself carries no
Batch hash. The caller checks current membership, status, account addresses, owners,
proposal allocation and freshness independently before asking for a signature.

Only a pending Batch with remaining items admits a protective vote. Rejection requires
zero executed items. Cancellation uses `proposal_cancel_v2` and can stop the remainder
after partial execution. Earlier items stay executed. The envelope holds one memo-free
vote with the connected member as payer and sole signer. It may carry the standard
compute limit and price before the vote, subject to the same fee ceiling. The gate
refuses approval, execution, closing and all agent votes.

## What this package does not see

- Whether the evidence is current. The transaction account, buffer account and lookup tables come from the caller's two-endpoint read; this package checks they match the transaction and the intent, not that they are what the chain holds.
- The contents of the outer lookup tables of an execute. Their entries feed only the inner instructions, which are bound by the transaction account and the payload hash.
- Whether the create key's pre-applied signature is valid. The network rejects an invalid one.
- What a venue prelude does beyond naming no signer. Its program is on the fixed list, so a new venue needs a change here.

## Tests

```
npm -w @opensquadron/txcheck test
npm -w @opensquadron/txcheck run typecheck
```

- `test/vectors.test.ts` checks parity with the committed Squads vectors: discriminators, PDAs, byte-exact re-encoding of every transaction vector, and compact vault messages. It also decodes the transaction and buffer account vectors, checks that a stored vault message re-encodes to its compact vector, and that the approve, execute and create vectors pass `verifyPrepared` with the intent they were built for.
- `test/verify.test.ts` and `test/guard.test.ts` hold one test per refusal. Their transactions are built with `@sqds/multisig` and web3.js, never with this package's encoders.
- `test/acceptance.test.ts` covers the SQ-08 acceptance. An extra instruction, a wrong PDA, a wrong fee payer, trailing bytes, a vote and a config create in an agent transaction are each refused, with six distinct codes.
- `test/findings.test.ts` holds one test per finding of `review-txcheck-gemini.md`, several replayed on LiteSVM; `test/sound.test.ts` holds the reviewer's checks of what was already sound.
- `test/sha256.test.ts` compares the package's synchronous SHA-256 with `node:crypto`.
