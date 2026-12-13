import { test } from "node:test";
import assert from "node:assert/strict";
import { SystemProgram, TransactionMessage } from "@solana/web3.js";
import type { PreparedTx, SignIntent, VerifyOptions } from "@opensquadron/contracts";
import { TxRefusedError, assertProposalOnly, checkProposalOnly, SQUADS_PROGRAM_ID } from "../src/index.ts";
import type { TxRefusalCode } from "../src/index.ts";
import {
  BLOCKHASH,
  EXECUTE_REMAINING,
  INDEX,
  MULTISIG,
  VAULT,
  agent,
  approve,
  bufferCreate,
  build,
  configCreate,
  configPayload,
  cuLimit,
  execute,
  intent,
  member,
  messageBytes,
  multisig,
  other,
  proposalCreate,
  vaultCreate,
  vaultTxAccount,
} from "./support/build.ts";

const A = agent.toBase58();
const PAYLOAD = messageBytes();
const PROPOSE = intent("vault.create", PAYLOAD);

function guardCode(p: PreparedTx, i: SignIntent = PROPOSE, options: VerifyOptions = {}): TxRefusalCode | "accepted" {
  const r = checkProposalOnly(p, A, i, options);
  return r.ok ? "accepted" : r.refusal.code;
}

test("an agent may create a vault transaction and its proposal, paying rent itself", () => {
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [cuLimit(250_000), vaultCreate(agent), proposalCreate(agent)], computeUnitLimit: 250_000 });
  const tx = assertProposalOnly(p, A, PROPOSE);
  assert.deepEqual(tx.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create"]);
  assert.equal(tx.feePayer, A);
});

test("a vote inside an agent transaction is refused as a vote, even when declared", () => {
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent), approve(agent)] });
  assert.equal(guardCode(p, intent("vault.createAndApprove", PAYLOAD)), "agentVoteForbidden");
  const shown = { transactionAccount: vaultTxAccount() };
  assert.equal(guardCode(build({ purpose: "proposal.vote", payer: agent, instructions: [approve(agent)] }), intent("approve", PAYLOAD), shown), "agentVoteForbidden");
  const cancel = multisig.instructions.proposalCancelV2({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent });
  assert.equal(guardCode(build({ purpose: "proposal.vote", payer: agent, instructions: [cancel] }), intent("cancel", PAYLOAD), shown), "agentVoteForbidden");
  const reject = multisig.instructions.proposalReject({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent });
  assert.equal(guardCode(build({ purpose: "proposal.vote", payer: agent, instructions: [reject] }), intent("reject", PAYLOAD), shown), "agentVoteForbidden");
});

test("a config proposal inside an agent transaction is refused as config", () => {
  assert.equal(guardCode(build({ purpose: "proposal.create", payer: agent, instructions: [configCreate(agent), proposalCreate(agent)] }), intent("config.create", configPayload())), "agentConfigForbidden");
});

test("an execute inside an agent transaction is refused as an execute", () => {
  assert.equal(guardCode(build({ purpose: "proposal.execute", payer: agent, instructions: [execute(agent, EXECUTE_REMAINING)] }), intent("execute", PAYLOAD)), "agentExecuteForbidden");
});

test("any program other than Squads and ComputeBudget is refused, and so is a close", () => {
  const steal = SystemProgram.transfer({ fromPubkey: agent, toPubkey: other, lamports: 1 });
  assert.equal(guardCode(build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent), steal] })), "agentInstructionForbidden");
  const close = multisig.instructions.vaultTransactionAccountsClose({ multisigPda: MULTISIG, rentCollector: VAULT, transactionIndex: INDEX });
  assert.equal(guardCode(build({ purpose: "accounts.close", payer: agent, instructions: [close] }), intent("close", PAYLOAD)), "agentInstructionForbidden");
});

test("a vault message that calls Squads is refused", () => {
  const inner = new TransactionMessage({
    payerKey: VAULT,
    recentBlockhash: BLOCKHASH,
    instructions: [multisig.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member: VAULT })],
  });
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent, { message: inner }), proposalCreate(agent)] });
  assert.equal(guardCode(p, intent("vault.create", messageBytes(inner))), "agentInnerSquadsCall");
  assert.ok(inner.instructions[0]?.programId.toBase58() === SQUADS_PROGRAM_ID);
});

