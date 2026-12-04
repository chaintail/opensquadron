/**
 * `assertProposalOnly`: the guard every agent transaction passes before the agent's Initiate-only key
 * signs it (PLAN sections 3.3 and 3.7). An agent may create a vault transaction, its proposal and the
 * buffer that carries a large message. It never votes, executes, or proposes or makes a config change.
 *
 * The guard classifies every instruction from the bytes first, so a forbidden instruction is refused
 * for what it is even when the transaction declares it honestly; then the full `verifyPrepared` rule
 * applies with the agent key as the connected key.
 */
import type { Address, PreparedTx, PreparedTxPurpose } from "@opensquadron/contracts";
import { addressBytes } from "./bytes.ts";
import { refuse } from "./refusal.ts";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  CONFIG_INSTRUCTIONS,
  EXECUTE_INSTRUCTIONS,
  SQUADS_PROGRAM_ID,
  VOTE_INSTRUCTIONS,
  decodeVaultMessage,
  squadsInstructionName,
} from "./squads.ts";
import type { SquadsInstructionName } from "./squads.ts";
import { decodePreparedTx, toRefusal, verifyPrepared } from "./verify.ts";
import type { CheckedTx, TxCheckResult, VerifyOptions } from "./verify.ts";

/** The only purposes an agent transaction may state. */
export const AGENT_PURPOSES: readonly PreparedTxPurpose[] = ["proposal.create", "buffer.step"];

/** The only Squads instructions an agent transaction may hold. */
export const AGENT_SQUADS_INSTRUCTIONS: readonly SquadsInstructionName[] = [
  "vault_transaction_create",
  "vault_transaction_create_from_buffer",
  "proposal_create",
  "transaction_buffer_create",
  "transaction_buffer_extend",
];

const SQUADS_ID_BYTES = addressBytes(SQUADS_PROGRAM_ID);

function containsSquadsId(bytes: Uint8Array): boolean {
  outer: for (let i = 0; i + 32 <= bytes.length; i++) {
    for (let j = 0; j < 32; j++) if (bytes[i + j] !== SQUADS_ID_BYTES[j]) continue outer;
    return true;
  }
  return false;
}

function check(prepared: PreparedTx, agentKey: Address, options: VerifyOptions): CheckedTx {
  const decoded = decodePreparedTx(prepared);
  if (!decoded.ok) refuse(decoded.refusal.code, decoded.refusal.detail, decoded.refusal.instruction);
  const m = decoded.tx.message;

  // what the bytes hold, before anything they declare
  m.instructions.forEach((ix, i) => {
    const programId = m.staticKeys[ix.programIdIndex] as Address;
    if (programId === COMPUTE_BUDGET_PROGRAM_ID) return;
    if (programId !== SQUADS_PROGRAM_ID) refuse("agentInstructionForbidden", `program ${programId}`, i);
    const name = squadsInstructionName(ix.data);
    if (name === null) refuse("unknownSquadsInstruction", "unknown discriminator", i);
    if (VOTE_INSTRUCTIONS.includes(name)) refuse("agentVoteForbidden", name, i);
    if (EXECUTE_INSTRUCTIONS.includes(name)) refuse("agentExecuteForbidden", name, i);
    if (CONFIG_INSTRUCTIONS.includes(name)) refuse("agentConfigForbidden", name, i);
    if (!AGENT_SQUADS_INSTRUCTIONS.includes(name)) refuse("agentInstructionForbidden", name, i);
  });
  if (!AGENT_PURPOSES.includes(prepared.purpose)) refuse("agentPurposeForbidden", `purpose ${prepared.purpose}`);

  // the full rule, with the agent key as the only signer
  const r = verifyPrepared(prepared, agentKey, options);
  if (!r.ok) refuse(r.refusal.code, r.refusal.detail, r.refusal.instruction);

  // the proposed vault message may not call Squads itself
  for (const s of r.tx.squads) {
    if (s.innerMessage?.accountKeys.includes(SQUADS_PROGRAM_ID)) refuse("agentInnerSquadsCall", "the vault message names the Squads program", s.index);
    if (s.decoded.name === "transaction_buffer_create" || s.decoded.name === "transaction_buffer_extend") {
      const chunk = s.decoded.args.buffer;
      if (s.decoded.name === "transaction_buffer_create" && chunk.length === s.decoded.args.finalBufferSize) {
        const inner = decodeVaultMessage(chunk, s.index);
        if (inner.accountKeys.includes(SQUADS_PROGRAM_ID)) refuse("agentInnerSquadsCall", "the buffered vault message names the Squads program", s.index);
      } else if (containsSquadsId(chunk)) {
        refuse("agentInnerSquadsCall", "the buffer chunk holds the Squads program id", s.index);
      }
    }
  }
  return r.tx;
}

/** The proposal-only rule as a result: the checked transaction or one typed refusal. Never throws. */
export function checkProposalOnly(prepared: PreparedTx, agentKey: Address, options: VerifyOptions = {}): TxCheckResult {
  try {
    return { ok: true, tx: check(prepared, agentKey, options) };
  } catch (e) {
    return { ok: false, refusal: toRefusal(e) };
  }
}

/**
 * Throws `TxRefusedError` unless the transaction only creates a proposal (or a buffer for one) and
 * passes `verifyPrepared` for the agent key. Call it immediately before the agent key signs.
 */
export function assertProposalOnly(prepared: PreparedTx, agentKey: Address, options: VerifyOptions = {}): CheckedTx {
  const r = checkProposalOnly(prepared, agentKey, options);
  if (!r.ok) refuse(r.refusal.code, r.refusal.detail, r.refusal.instruction);
  return r.tx;
}
