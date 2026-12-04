import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionMessage } from "@solana/web3.js";
import { AuthorityType, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, createSetAuthorityInstruction, createTransferCheckedInstruction } from "@solana/spl-token";
import * as sdk from "@sqds/multisig";
import type { SignIntent } from "@opensquadron/contracts";
import { assertProposalOnly, sha256Hex, TxRefusedError } from "@opensquadron/txcheck";
import { decodeStoredMessage } from "@opensquadron/decode";
import { advance, approve, createVaultTransaction, execute, propose, requireSuccess, sendV0 } from "@opensquadron/testkit";
import { localSquad, prepared } from "./security-fixture.ts";

test("agent permission bit: Initiate-only cannot approve, reject, cancel or execute", async t => {
  const { svm, squad, agent, human, inner } = localSquad();
  const initiating = { ...squad, member: agent };
  const observations = [];
  for (const operation of ["approve", "reject", "cancel", "execute"] as const) {
    const transaction = createVaultTransaction(svm, initiating, inner);
    requireSuccess(propose(svm, initiating));
    // Cancel and execute are exercised on an Approved proposal; a status failure cannot pass.
    if (operation === "cancel" || operation === "execute") requireSuccess(approve(svm, initiating, transaction.idx, human));
    const result = operation === "execute" ? await execute(svm, initiating, { member: agent })
      : operation === "approve" ? approve(svm, initiating, transaction.idx, agent)
      : sendV0(svm, agent, [agent], [operation === "reject"
        ? sdk.instructions.proposalReject({ multisigPda: squad.multisigPda, transactionIndex: transaction.idx, member: agent.publicKey })
        : sdk.instructions.proposalCancelV2({ multisigPda: squad.multisigPda, transactionIndex: transaction.idx, member: agent.publicKey })], `agent ${operation}`);
    const unauthorized = result.logs.some(line => /Error Code: Unauthorized\./.test(line));
    observations.push({ operation, ok: result.ok, unauthorized, size: result.size, units: result.unitsConsumed.toString() });
    advance(svm);
  }
  const [account] = sdk.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data);
  const mask = account.members.find(member => member.key.equals(agent.publicKey))!.permissions.mask;
  t.diagnostic(`QA09_PERMISSIONS ${JSON.stringify({ mask, observations })}`);
  assert.deepEqual(observations.map(row => [row.operation, row.ok, row.unauthorized]),
    ["approve", "reject", "cancel", "execute"].map(operation => [operation, false, true]));
  assert.equal(mask, 1);
});

test("agent guard: independently built proposal allowed; vote, execute and config refused by name", () => {
  const { svm, squad, agent, inner } = localSquad();
  const index = 1n;
  const message = new TransactionMessage({ payerKey: squad.vaultPda, recentBlockhash: svm.latestBlockhash(), instructions: inner });
  const vault = sdk.instructions.vaultTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: index,
    creator: agent.publicKey, rentPayer: agent.publicKey, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: message });
  // What the agent chose: this vault transaction at this index, never read from the prepared bytes.
  const intent: SignIntent = { action: "vault.create", multisig: squad.multisigPda.toBase58(), vaultIndex: 0, transactionIndex: index.toString(),
    payloadHash: sha256Hex(Uint8Array.from(sdk.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: [], vaultPda: squad.vaultPda }))) };
  const proposal = sdk.instructions.proposalCreate({ multisigPda: squad.multisigPda, transactionIndex: index,
    creator: agent.publicKey, rentPayer: agent.publicKey });
  const pack = (instructions: Parameters<typeof prepared>[3], names: string[], purpose: Parameters<typeof prepared>[5]) =>
    prepared(svm, squad, agent, instructions, names, purpose, index);
  const accepted = assertProposalOnly(pack([vault, proposal], ["vault_transaction_create", "proposal_create"], "proposal.create"), agent.publicKey.toBase58(), intent);
  assert.deepEqual(accepted.squads.map(row => row.name), ["vault_transaction_create", "proposal_create"]);
  const refuse = (tx: ReturnType<typeof pack>, code: string) => assert.throws(() => assertProposalOnly(tx, agent.publicKey.toBase58(), intent),
    (error: unknown) => error instanceof TxRefusedError && error.refusal.code === code);
  for (const [name, instruction] of [
    ["proposal_approve", sdk.instructions.proposalApprove({ multisigPda: squad.multisigPda, transactionIndex: index, member: agent.publicKey })],
    ["proposal_reject", sdk.instructions.proposalReject({ multisigPda: squad.multisigPda, transactionIndex: index, member: agent.publicKey })],
    ["proposal_cancel_v2", sdk.instructions.proposalCancelV2({ multisigPda: squad.multisigPda, transactionIndex: index, member: agent.publicKey })],
  ] as const) {
    refuse(pack([instruction], [name], "proposal.vote"), "agentVoteForbidden");
    refuse(pack([vault, proposal, instruction], ["vault_transaction_create", "proposal_create", name], "proposal.create"), "agentVoteForbidden");
  }
  const config = sdk.instructions.configTransactionCreate({ multisigPda: squad.multisigPda, transactionIndex: index,
    creator: agent.publicKey, rentPayer: agent.publicKey, actions: [{ __kind: "ChangeThreshold", newThreshold: 1 }] });
  refuse(pack([config, proposal], ["config_transaction_create", "proposal_create"], "proposal.create"), "agentConfigForbidden");
  const executeIx = sdk.generated.createVaultTransactionExecuteInstruction({ multisig: squad.multisigPda,
    proposal: sdk.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: index })[0],
    transaction: sdk.getTransactionPda({ multisigPda: squad.multisigPda, index })[0], member: agent.publicKey });
  refuse(pack([executeIx], ["vault_transaction_execute"], "proposal.execute"), "agentExecuteForbidden");
});

test("hidden authority change: stored transfer bundle exposes every SetAuthority danger", () => {
  const owner = Keypair.generate().publicKey;
  const source = Keypair.generate().publicKey;
  const destination = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const attacker = Keypair.generate().publicKey;
  const blockhash = Keypair.generate().publicKey.toBase58();
  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    for (const authority of [attacker, null]) for (const role of [AuthorityType.AccountOwner, AuthorityType.CloseAccount, AuthorityType.MintTokens, AuthorityType.FreezeAccount]) {
      const transfer = createTransferCheckedInstruction(source, mint, destination, owner, 1_000_001n, 6, [], program);
      const change = createSetAuthorityInstruction(source, owner, role, authority, [], program);
      for (const instructions of [[change, transfer], [transfer, change], [transfer, change, transfer]]) {
        const bytes = sdk.utils.transactionMessageToMultisigTransactionMessageBytes({
          message: new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions }), vaultPda: owner });
        const decoded = decodeStoredMessage(bytes, { encoding: "compact" });
        assert.equal(decoded.actions.length, instructions.length);
        assert.deepEqual(decoded.actions.filter(action => action.kind === "token.authority"), [{
          kind: "token.authority", op: "setAuthority", account: source.toBase58(), ...(authority ? { to: authority.toBase58() } : {}),
        }]);
        assert.deepEqual(decoded.flags, [{ code: "AUTHORITY_CHANGE", severity: "danger", enforcement: "advisory",
          evidence: { account: source.toBase58(), authorityType: String(role), to: authority?.toBase58() ?? "none" } }]);
        assert.equal(decoded.actions.filter(action => action.kind === "transfer").length, instructions.length - 1);
      }
      const clean = sdk.utils.transactionMessageToMultisigTransactionMessageBytes({
        message: new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions: [transfer] }), vaultPda: owner });
      assert.deepEqual(decodeStoredMessage(clean, { encoding: "compact" }).flags, []);
    }
  }
});
