/**
 * SQ-08 acceptance: an extra instruction, a wrong PDA, a wrong fee payer, trailing bytes, and a vote and
 * a config create inside an agent transaction are each refused, each with a distinct reason.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SystemProgram } from "@solana/web3.js";
import { checkProposalOnly, verifyPrepared } from "../src/index.ts";
import type { TxCheckResult } from "../src/index.ts";
import { INDEX, agent, approve, build, bytesOf, configCreate, member, other, proposalCreate, vaultCreate, withBytes } from "./support/build.ts";

const K = member.toBase58();
const code = (r: TxCheckResult) => (r.ok ? "accepted" : r.refusal.code);

test("six tampered transactions, six distinct refusals", () => {
  const good = build({ purpose: "proposal.vote", instructions: [approve(member)] });
  assert.equal(code(verifyPrepared(good, K)), "accepted");
  const agentGood = build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent)] });
  assert.equal(code(checkProposalOnly(agentGood, agent.toBase58())), "accepted");

  const results = {
    extraInstruction: code(
      verifyPrepared(build({ purpose: "proposal.vote", instructions: [approve(member), SystemProgram.transfer({ fromPubkey: member, toPubkey: other, lamports: 1 })] }), K),
    ),
    wrongPda: code(verifyPrepared(build({ purpose: "proposal.vote", instructions: [approve(member, INDEX + 1n)] }), K)),
    wrongFeePayer: code(verifyPrepared(build({ purpose: "proposal.vote", instructions: [approve(member)], payer: other }), K)),
    trailingBytes: code(verifyPrepared(withBytes(good, Uint8Array.from([...bytesOf(good), 0])), K)),
    agentVote: code(
      checkProposalOnly(build({ purpose: "proposal.create", payer: agent, instructions: [vaultCreate(agent), proposalCreate(agent), approve(agent)] }), agent.toBase58()),
    ),
    agentConfigCreate: code(
      checkProposalOnly(build({ purpose: "proposal.create", payer: agent, instructions: [configCreate(agent), proposalCreate(agent)] }), agent.toBase58()),
    ),
  };
  assert.deepEqual(results, {
    extraInstruction: "instructionNotAllowed",
    wrongPda: "wrongPda",
    wrongFeePayer: "wrongFeePayer",
    trailingBytes: "trailingBytes",
    agentVote: "agentVoteForbidden",
    agentConfigCreate: "agentConfigForbidden",
  });
  assert.equal(new Set(Object.values(results)).size, 6);
});
