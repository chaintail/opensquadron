/**
 * Tool 5 (PLAN section 3.7 step 6): draft the chosen option as a Squads proposal created by the agent key,
 * with memo `agent:<runId>`, and give each transaction the `SignIntent` and evidence its signature needs.
 *
 * The intent is the proposal the agent chose: action `vault.create` (or `buffer.write` for a buffer step),
 * the squadron, the plan's vault, the index the options were sized for and the SHA-256 of the vault message
 * the agent compiles itself from the plan. Nothing in it is read from the prepared transactions. The signing
 * itself is `signProposalOnly` (packages/agent/src/guard/sign.ts), which checks every byte against that intent.
 */
import type {
  Address, InnerPlan, PreparedTx, Rpc, SignIntent, SquadsBuilders, U64,
} from "@opensquadron/contracts";
import type { AgentRunOption } from "@opensquadron/contracts/agentic";
import { agentMemo } from "@opensquadron/contracts/agentic";
import { signingLookupTable } from "@opensquadron/solana";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { SQUADS_PROGRAM_ID, assertProposalOnly, checkProposalOnly, vaultPda } from "@opensquadron/txcheck";
import type { VerifyOptions } from "@opensquadron/txcheck";
import { signProposalOnly } from "../guard/server.ts";
import type { AgentSigner, GuardedSignature } from "../guard/server.ts";
import { vaultMessageCandidates } from "./message.ts";
import type { LookupTables } from "./message.ts";

/** One transaction of a draft, with what `signProposalOnly` needs besides the signer. */
export interface DraftStep {
  prepared: PreparedTx;
  intent: SignIntent;
  /** Evidence known when drafting: the complete vault message for buffer steps, and the lookup tables read. */
  options: VerifyOptions;
  /**
   * Set on the create from a buffer: the buffer the earlier steps write. Its account must be read from two
   * endpoints after those steps land and passed as `transactionBuffer` when this step is signed.
   */
  buffer?: Address;
}

export interface AgentDraft {
  optionId: string;
  multisig: Address;
  transactionIndex: U64;
  /** The plan as proposed, memo included. */
  plan: InnerPlan;
  /** The vault message the proposal carries and its SHA-256. */
  vaultMessage: Uint8Array;
  payloadHash: string;
  /** Submit in order, confirming each before signing the next. */
  steps: DraftStep[];
}

export interface DraftArgs {
  /** The agent host's two-endpoint client. */
  rpc: Rpc;
  /** The agent key: creator and rent payer of the proposal. */
  agent: Address;
  multisig: Address;
  runId: string;
  option: AgentRunOption;
  /** The index the options were sized for (`ToolsResult.transactionIndex`). */
  transactionIndex: U64;
  /** Defaults to the Squads write builders on `rpc`. */
  builders?: Pick<SquadsBuilders, "createProposal">;
}

/** Lookup table contents from a two-endpoint read. Refuses a mismatch or a missing table. */
export async function readLookupTables(rpc: Rpc, addresses: readonly Address[]): Promise<LookupTables> {
  const unique = [...new Set(addresses)];
  if (unique.length === 0) return {};
  const { accounts, read } = await rpc.readVerified(unique);
  const [first, second] = read.endpoints;
  if (!read.match || !first || !second || first === second) throw new Error("The two endpoints disagree on the lookup tables");
  const out: Record<Address, Address[]> = {};
  unique.forEach((address, i) => {
    const info = accounts[i];
    if (!info || info.address !== address) throw new Error(`Lookup table ${address} was not found`);
    // Owner, layout and activation are checked as the signing path checks them.
    out[address] = signingLookupTable(info, address).state.addresses.map((k) => k.toBase58());
  });
  return out;
}

/** The TransactionBuffer account from a two-endpoint read, for the create from that buffer. */
export async function readTransactionBuffer(rpc: Rpc, address: Address): Promise<Uint8Array> {
  const { accounts, read } = await rpc.readVerified([address]);
  if (!read.match) throw new Error("The two endpoints disagree on the transaction buffer");
  const info = accounts[0];
  if (!info || info.address !== address) throw new Error(`Transaction buffer ${address} was not found`);
  if (info.owner !== SQUADS_PROGRAM_ID) throw new Error(`Transaction buffer ${address} is not a Squads account`);
  return Uint8Array.from(atob(info.dataB64), (c) => c.charCodeAt(0));
}

function intentFor(action: SignIntent["action"], args: DraftArgs, plan: InnerPlan, payloadHash: string): SignIntent {
  return { action, multisig: args.multisig, vaultIndex: plan.vaultIndex, transactionIndex: args.transactionIndex, payloadHash };
}

/**
 * Builds the proposal of `args.option` and the intent of each of its transactions. Throws the guard's
 * `TxRefusedError` when a prepared transaction does more than create that proposal (or write its buffer):
 * the run is then `refused-by-guard` and nothing is signed.
 */
export async function draftProposal(args: DraftArgs): Promise<AgentDraft> {
  const plan: InnerPlan = { ...args.option.plan, memo: agentMemo(args.runId) };
  const builders = args.builders ?? createSquadsWriteBuilders(args.rpc);
  const tables = await readLookupTables(args.rpc, plan.lookupTables);
  const evidence: VerifyOptions = plan.lookupTables.length > 0 ? { lookupTables: tables } : {};
  const vault = vaultPda(args.multisig, plan.vaultIndex);
  const candidates = vaultMessageCandidates(plan, vault, tables);
  const prepared = await builders.createProposal({ multisig: args.multisig, creator: args.agent, rentPayer: args.agent, plan, alsoApprove: false });
  if (prepared.length === 0) throw new Error("The Squads builders returned no transaction");

  if (prepared.length === 1) {
    // Inline: the builders carry the message without tables when it fits, otherwise with them. Both
    // candidates are the agent's own compilation of its plan; the one these bytes carry passes the guard.
    const tx = prepared[0]!;
    const chosen = candidates.find((c) => checkProposalOnly(tx, args.agent, intentFor("vault.create", args, plan, c.hash), evidence).ok);
    if (chosen === undefined) {
      assertProposalOnly(tx, args.agent, intentFor("vault.create", args, plan, candidates[0]!.hash), evidence);
      throw new Error("The prepared proposal does not carry the agent's plan");
    }
    return {
      optionId: args.option.id, multisig: args.multisig, transactionIndex: args.transactionIndex, plan,
      vaultMessage: chosen.bytes, payloadHash: chosen.hash,
      steps: [{ prepared: tx, intent: intentFor("vault.create", args, plan, chosen.hash), options: evidence }],
    };
  }

  // Buffer path: the builders always compile the buffered message with the plan's tables.
  const message = candidates.find((c) => c.tables) ?? candidates[0]!;
  const steps: DraftStep[] = [];
  let buffer: Address | undefined;
  for (const [i, tx] of prepared.entries()) {
    const last = i === prepared.length - 1;
    if (!last) {
      const intent = intentFor("buffer.write", args, plan, message.hash);
      const options: VerifyOptions = { ...evidence, vaultMessage: message.bytes };
      const checked = assertProposalOnly(tx, args.agent, intent, options);
      const written = checked.squads.find((s) => s.name === "transaction_buffer_create" || s.name === "transaction_buffer_extend");
      const address = written?.accounts["transactionBuffer"];
      if (address === undefined || (buffer !== undefined && address !== buffer)) throw new Error("The buffer steps do not write one buffer");
      buffer = address;
      steps.push({ prepared: tx, intent, options });
    } else {
      if (buffer === undefined) throw new Error("A create from a buffer without buffer steps");
      steps.push({ prepared: tx, intent: intentFor("vault.create", args, plan, message.hash), options: evidence, buffer });
    }
  }
  return {
    optionId: args.option.id, multisig: args.multisig, transactionIndex: args.transactionIndex, plan,
    vaultMessage: message.bytes, payloadHash: message.hash, steps,
  };
}

/**
 * Signs one step through `signProposalOnly` with the step's intent. The create from a buffer needs the
 * buffer account read after the buffer steps landed (`readTransactionBuffer`).
 */
export async function signDraftStep(step: DraftStep, signer: AgentSigner, transactionBuffer?: Uint8Array): Promise<GuardedSignature> {
  if (step.buffer !== undefined && transactionBuffer === undefined) {
    throw new Error(`Read the transaction buffer ${step.buffer} from two endpoints before signing the create from it`);
  }
  const options: VerifyOptions = transactionBuffer === undefined ? step.options : { ...step.options, transactionBuffer };
  return signProposalOnly(step.prepared, signer, step.intent, options);
}
