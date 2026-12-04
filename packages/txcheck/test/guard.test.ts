import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, SystemProgram, TransactionMessage } from "@solana/web3.js";
import type { PreparedTx } from "@opensquadron/contracts";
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
  build,
  configCreate,
  cuLimit,
  execute,
  member,
  multisig,
  other,
  proposalCreate,
  vaultCreate,
} from "./support/build.ts";

const A = agent.toBase58();

function guardCode(p: PreparedTx): TxRefusalCode | "accepted" {
  const r = checkProposalOnly(p, A);
  return r.ok ? "accepted" : r.refusal.code;
}

test("an agent may create a vault transaction and its proposal, paying rent itself", () => {
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [cuLimit(250_000), vaultCreate(agent), proposalCreate(agent)], computeUnitLimit: 250_000 });
  const tx = assertProposalOnly(p, A);
  assert.deepEqual(tx.squads.map((s) => s.name), ["vault_transaction_create", "proposal_create"]);
  assert.equal(tx.feePayer, A);
});

test("an agent may write a buffer", () => {
  const enc = new TextEncoder();
  const [buffer] = PublicKey.findProgramAddressSync(
    [enc.encode("multisig"), MULTISIG.toBytes(), enc.encode("transaction_buffer"), agent.toBytes(), Uint8Array.of(0)],
    multisig.PROGRAM_ID,
  );
  const ix = multisig.generated.createTransactionBufferCreateInstruction(
    { multisig: MULTISIG, transactionBuffer: buffer, creator: agent, rentPayer: agent },
    { args: { bufferIndex: 0, vaultIndex: 0, finalBufferHash: new Array(32).fill(0), finalBufferSize: 64, buffer: new Uint8Array(32).fill(2) } },
  );
  assert.equal(guardCode(build({ purpose: "buffer.step", payer: agent, instructions: [ix], transactionIndex: null })), "accepted");
});

test("a vote inside an agent transaction is refused as a vote, even when declared", () => {
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent), approve(agent)] });
  assert.equal(guardCode(p), "agentVoteForbidden");
  assert.equal(guardCode(build({ purpose: "proposal.vote", payer: agent, instructions: [approve(agent)] })), "agentVoteForbidden");
  const cancel = multisig.instructions.proposalCancelV2({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent });
  assert.equal(guardCode(build({ purpose: "proposal.vote", payer: agent, instructions: [cancel] })), "agentVoteForbidden");
  const reject = multisig.instructions.proposalReject({ multisigPda: MULTISIG, transactionIndex: INDEX, member: agent });
  assert.equal(guardCode(build({ purpose: "proposal.vote", payer: agent, instructions: [reject] })), "agentVoteForbidden");
});

test("a config proposal inside an agent transaction is refused as config", () => {
  assert.equal(guardCode(build({ purpose: "proposal.create", payer: agent, instructions: [configCreate(agent), proposalCreate(agent)] })), "agentConfigForbidden");
});

test("an execute inside an agent transaction is refused as an execute", () => {
  assert.equal(guardCode(build({ purpose: "proposal.execute", payer: agent, instructions: [execute(agent, EXECUTE_REMAINING)] })), "agentExecuteForbidden");
});

test("any program other than Squads and ComputeBudget is refused, and so is a close", () => {
  const steal = SystemProgram.transfer({ fromPubkey: agent, toPubkey: other, lamports: 1 });
  assert.equal(guardCode(build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent), steal] })), "agentInstructionForbidden");
  const close = multisig.instructions.vaultTransactionAccountsClose({ multisigPda: MULTISIG, rentCollector: VAULT, transactionIndex: INDEX });
  assert.equal(guardCode(build({ purpose: "accounts.close", payer: agent, instructions: [close] })), "agentInstructionForbidden");
});

test("a proposal-only transaction with a purpose outside the agent's is refused", () => {
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent)] });
  assert.equal(guardCode({ ...p, purpose: "proposal.vote" }), "agentPurposeForbidden");
});

test("a vault message that calls Squads is refused", () => {
  const inner = new TransactionMessage({
    payerKey: VAULT,
    recentBlockhash: BLOCKHASH,
    instructions: [multisig.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: INDEX, member: VAULT })],
  });
  const p = build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent, { message: inner }), proposalCreate(agent)] });
  assert.equal(guardCode(p), "agentInnerSquadsCall");
  assert.ok(inner.instructions[0]?.programId.toBase58() === SQUADS_PROGRAM_ID);
});

test("the full rule applies to the agent key: another payer or signer is refused", () => {
  assert.equal(guardCode(build({ purpose: "proposal.create", payer: member, instructions: [vaultCreate(agent), proposalCreate(agent)] })), "wrongFeePayer");
  assert.equal(guardCode(build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(member), proposalCreate(agent)] })), "unexpectedSigner");
});

test("assertProposalOnly throws a typed error", () => {
  const p = build({ purpose: "proposal.vote", payer: agent, instructions: [approve(agent)] });
  assert.throws(() => assertProposalOnly(p, A), (e: unknown) => e instanceof TxRefusedError && e.refusal.code === "agentVoteForbidden");
});
