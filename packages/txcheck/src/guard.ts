/**
 * `assertProposalOnly`: the guard every agent transaction passes before the agent's Initiate-only key
 * signs it (PLAN sections 3.3 and 3.7). An agent may create a vault transaction with its proposal, and
 * write the buffer that carries a large message. It never votes, executes, or proposes or makes a
 * config change, and it never proposes a transaction without creating it in the same transaction.
 *
 * The guard classifies every instruction from the bytes first, so a forbidden instruction is refused
 * for what it is even when the transaction declares it honestly; then the full `verifyPrepared` rule
 * applies with the agent key as the connected key and the agent's own intent. Last, the complete vault
 * message (inline, from the buffer account, or the complete message a buffer step writes) is resolved
 * through the lookup tables the agent read, and no key in it may be the Squads program.
 */
import type { Address, PreparedTx, PreparedTxPurpose, SignAction, SignIntent, VerifyOptions } from "@opensquadron/contracts";
import { AGENT_SIGN_ACTIONS } from "@opensquadron/contracts";
import { refuse } from "./refusal.ts";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  CONFIG_INSTRUCTIONS,
  EXECUTE_INSTRUCTIONS,
  SQUADS_PROGRAM_ID,
  VOTE_INSTRUCTIONS,
  squadsInstructionName,
} from "./squads.ts";
import type { SquadsInstructionName, VaultMessage } from "./squads.ts";
import { decodePreparedTx, toRefusal, verifyPrepared } from "./verify.ts";
import type { CheckedTx, TxCheckResult } from "./verify.ts";

/** The only purposes an agent transaction may state. */
export const AGENT_PURPOSES: readonly PreparedTxPurpose[] = ["proposal.create", "buffer.step"];

/** The only actions an agent intent may name. */
export const AGENT_ACTIONS: readonly SignAction[] = AGENT_SIGN_ACTIONS;

/** The only Squads instructions an agent transaction may hold. */
export const AGENT_SQUADS_INSTRUCTIONS: readonly SquadsInstructionName[] = [
  "vault_transaction_create",
  "vault_transaction_create_from_buffer",
  "proposal_create",
  "transaction_buffer_create",
  "transaction_buffer_extend",
];

/** Every key a vault message names, with the ones it loads from lookup tables resolved. */
export function resolveVaultMessageKeys(inner: VaultMessage, tables: VerifyOptions["lookupTables"], instruction?: number): Address[] {
  const keys = [...inner.accountKeys];
  for (const l of inner.addressTableLookups) {
    const table = tables !== undefined && Object.hasOwn(tables, l.accountKey) ? tables[l.accountKey] : undefined;
    if (!Array.isArray(table)) refuse("lookupTableNotAllowed", `the vault message loads from ${l.accountKey}, which the device did not read`, instruction);
    for (const e of [...l.writableIndexes, ...l.readonlyIndexes]) {
      const key = table[e];
      if (typeof key !== "string") refuse("lookupTableNotAllowed", `${l.accountKey} has no entry ${e}`, instruction);
      keys.push(key);
    }
  }
  return keys;
}

const CARRIES_MESSAGE: readonly SquadsInstructionName[] = [
  "vault_transaction_create",
  "vault_transaction_create_from_buffer",
  "transaction_buffer_create",
  "transaction_buffer_extend",
];

function check(prepared: PreparedTx, agentKey: Address, intent: SignIntent, options: VerifyOptions): CheckedTx {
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
  if (typeof intent !== "object" || intent === null || !AGENT_ACTIONS.includes(intent.action)) {
    refuse("agentPurposeForbidden", `action ${String(intent?.action)}`);
  }

  // the full rule, with the agent key as the only signer and the agent's own intent
  const r = verifyPrepared(prepared, agentKey, intent, options);
  if (!r.ok) refuse(r.refusal.code, r.refusal.detail, r.refusal.instruction);

  // the complete, resolved vault message may not call or name the Squads program
  for (const s of r.tx.squads) {
    if (!CARRIES_MESSAGE.includes(s.name)) continue;
    if (s.innerMessage === undefined) refuse("innerMessageMalformed", `${s.name} without its complete vault message`, s.index);
    const keys = resolveVaultMessageKeys(s.innerMessage, options.lookupTables, s.index);
    if (keys.includes(SQUADS_PROGRAM_ID)) refuse("agentInnerSquadsCall", "the vault message names the Squads program", s.index);
  }
  return r.tx;
}

/** The proposal-only rule as a result: the checked transaction or one typed refusal. Never throws. */
export function checkProposalOnly(prepared: PreparedTx, agentKey: Address, intent: SignIntent, options: VerifyOptions = {}): TxCheckResult {
  try {
    return { ok: true, tx: check(prepared, agentKey, intent, options ?? {}) };
  } catch (e) {
    return { ok: false, refusal: toRefusal(e) };
  }
}

/**
 * Throws `TxRefusedError` unless the transaction only creates the vault proposal the agent's intent
 * names (or writes a buffer for it) and passes `verifyPrepared` for the agent key. Call it immediately
 * before the agent key signs.
 */
export function assertProposalOnly(prepared: PreparedTx, agentKey: Address, intent: SignIntent, options: VerifyOptions = {}): CheckedTx {
  const r = checkProposalOnly(prepared, agentKey, intent, options);
  if (!r.ok) refuse(r.refusal.code, r.refusal.detail, r.refusal.instruction);
  return r.tx;
}
