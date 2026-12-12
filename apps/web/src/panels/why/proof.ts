import { verifiedDataHash } from "@opensquadron/contracts";
import type { AccountInfo, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { AgentRunRecordSchema, AgentViewSchema, agentMemo, canonicalJson } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord, AgentView } from "@opensquadron/contracts/agentic";
import { MAX_CLOCK_SECONDS_GAP, signingLookupTable, SolanaRpc } from "@opensquadron/solana";
import { decodeSquadsAccount, proposalPda, squadronSnapshot, transactionPda, u64 } from "@opensquadron/squads";
import { sha256Hex } from "@opensquadron/txcheck";
import { isAddress } from "../../app/address.ts";
import { verifySigningNetwork } from "../../app/cluster.ts";
import { endpointPair } from "../../app/settings.ts";
import type { Settings } from "../../app/settings.ts";
import { creationRunId, samePlan, storedMessage } from "./creation.ts";

type Unproven = { ok: false; reason: "unverified" | "unavailable" | "membership" | "noProposal" };
type Creation = { ok: true; index: string; runId: string; signature: string; creator: string; slot: number };
export type RunProposalProof = Creation | Unproven;
type Scope = {
  settings: Settings;
  multisig: string;
  wallet: string;
  agent: AgentView;
  signal?: AbortSignal;
  request?: typeof fetch;
};
type RunInput = Scope & { run: AgentRunRecord };
type ProposalInput = Scope & {
  proposal: ProposalView;
  readRun?: (runId: string, signal: AbortSignal) => Promise<unknown>;
};
type Inspection = (Creation & { record?: AgentRunRecord }) | Unproven;

export class EvidenceError extends Error {
  readonly reason: Unproven["reason"];
  constructor(reason: Unproven["reason"]) {
    super("Proposal evidence unavailable");
    this.reason = reason;
  }
}

function requireProof(condition: unknown, reason: Unproven["reason"] = "unverified"): asserts condition {
  if (!condition) throw new EvidenceError(reason);
}

function checkMembers(snapshot: SquadronSnapshot, wallet: string, agent: AgentView) {
  const member = snapshot.members.find(m => m.key === agent.key);
  requireProof(wallet !== agent.key && snapshot.members.some(m => m.key === wallet), "membership");
  requireProof(member?.initiate && !member.vote && !member.execute);
}

function checkedRecord(value: unknown, multisig: string, agent: AgentView) {
  const parsed = AgentRunRecordSchema.safeParse(value);
  requireProof(parsed.success);
  const run = parsed.data;
  requireProof(run.multisig === multisig && run.at >= agent.createdAt && run.at <= Date.now());
  if (!run.proposal && run.status !== "proposed") throw new EvidenceError("noProposal");
  requireProof(run.status === "proposed" && run.proposal && run.chosen);
  const chosen = run.options.filter(o => o.id === run.chosen!.id);
  requireProof(chosen.length === 1 && chosen[0]!.plan.memo === agentMemo(run.runId));
  requireProof(sha256Hex(new TextEncoder().encode(canonicalJson(run.inputs))) === run.inputsHash);
  return { run, proposal: run.proposal, plan: chosen[0]!.plan };
}

/** Both surfaces use the same chain proof. A run page knows the signature. A proposal page
 * must first find it because the Squads account does not retain the creation memo. */
async function inspect(input: RunInput | ProposalInput): Promise<Inspection> {
  const { settings, multisig, wallet, request = globalThis.fetch } = input;
  const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(input.signal ? [input.signal] : [])]);
  const pair = endpointPair(settings);
  requireProof(settings.network === "mainnet-beta" && pair.ok, "unavailable");
  const agent = AgentViewSchema.safeParse(input.agent);
  requireProof(agent.success && agent.data.multisig === multisig && agent.data.state !== "notMember");
  requireProof(isAddress(multisig) && isAddress(wallet) && isAddress(agent.data.key));
  const record = "run" in input ? checkedRecord(input.run, multisig, agent.data) : undefined;
  const view = "proposal" in input ? input.proposal : undefined;
  const index = record?.proposal.index ?? view!.index;
  requireProof(u64(index) > 0n);
  const proposal = proposalPda(multisig, index);
  const transaction = transactionPda(multisig, index);
  function paired(read: { match: boolean; endpoints: [string, string] }) {
    requireProof(read.match && pair.pair.every(url => url && read.endpoints.some(ep => new URL(ep).href === new URL(url).href)));
  }
  if (view) {
    requireProof(view.kind === "vault" && view.multisig === multisig && view.creator === agent.data.key &&
      view.pdas.proposal === proposal && view.pdas.transaction === transaction);
    paired(view.read);
  }

  signal.throwIfAborted();
  const noSession: typeof fetch = (url, init) => request(url, {
    ...init, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });
  await verifySigningNetwork(settings, noSession);
  const rpc = new SolanaRpc([...pair.pair], { fetch: noSession, retries: 0, timeoutMs: 6500, signal });
  const current = await rpc.readClock({ commitment: "confirmed", signal });
  paired(current.read);
  requireProof(current.clock && Math.abs(Date.now() - current.clock.unixTimestamp * 1000) <= MAX_CLOCK_SECONDS_GAP * 1000, "unavailable");
  const minSlot = current.clock.slot;

  async function accountsAt(addresses: string[], minContextSlot: number): Promise<AccountInfo[]> {
    const { read, accounts } = await rpc.readVerified(addresses, { commitment: "confirmed", minContextSlot, signal });
    paired(read);
    return addresses.map((address, i) => {
      const account = accounts[i];
      requireProof(account, "unavailable");
      requireProof(account.address === address && account.slot >= minContextSlot);
      return account;
    });
  }
  const [s, p, t] = await accountsAt([multisig, proposal, transaction], minSlot);
  const squad = squadronSnapshot(s!, []);
  checkMembers(squad, wallet, agent.data);
  const raw = decodeSquadsAccount(p!, "Proposal");
  const vault = decodeSquadsAccount(t!, "VaultTransaction");
  requireProof(u64(index) <= u64(squad.transactionIndex) && raw.multisig.toBase58() === multisig &&
    raw.transactionIndex.toString() === index && vault.multisig.toBase58() === multisig &&
    vault.index.toString() === index && vault.creator.toBase58() === agent.data.key);
  if (view) {
    const seen = view.read.accounts.find(item => item.address === transaction);
    requireProof(seen && view.vaultIndex === vault.vaultIndex && view.innerMessageB64 === storedMessage(vault).toString("base64") &&
      seen.dataHash === await verifiedDataHash(Buffer.from(t!.dataB64, "base64")));
  }

  async function readCreation(signature: string, slot?: number) {
    const result = await rpc.getTransactionVerified(signature, { commitment: "finalized" });
    paired(result.read);
    const tx = result.transaction;
    if (!tx) return undefined;
    requireProof(tx.slot <= t!.slot && (slot === undefined || slot === tx.slot));
    const runId = creationRunId(tx, signature, vault);
    return runId ? { ok: true as const, index, runId, creator: vault.creator.toBase58(), signature, slot: tx.slot } : undefined;
  }
  async function findCreation() {
    if (record) return readCreation(record.proposal.sig);
    const history = await rpc.getSignaturesForAddressVerified(transaction, { commitment: "finalized", limit: 25, signal });
    paired(history.read);
    // Usually a single creation, then a later execution. Bound work on noisy PDAs.
    const candidates = history.signatures.filter(item => item.err === null).reverse().slice(0, 6);
    for (const item of candidates) {
      const creation = await readCreation(item.signature, item.slot);
      if (creation) return creation;
    }
    return undefined;
  }
  const found = await findCreation();
  requireProof(found && (view?.memo === undefined || view.memo === agentMemo(found.runId)));
  signal.throwIfAborted();
  let result = record;
  if (!result) {
    requireProof("proposal" in input);
    if (!input.readRun) return found;
    result = checkedRecord(await input.readRun(found.runId, signal), multisig, agent.data);
  }
  requireProof(result.run.runId === found.runId && result.proposal.index === index && result.proposal.sig === found.signature);
  signal.throwIfAborted();
  const keys = vault.message.addressTableLookups.map(table => table.accountKey.toBase58());
  requireProof(keys.length <= 32 && new Set(keys).size === keys.length);
  // Recheck membership after reading the private record, including while lookup tables resolve.
  const [latest, ...tables] = await accountsAt([multisig, ...keys], s!.slot);
  checkMembers(squadronSnapshot(latest!, []), wallet, agent.data);
  requireProof(samePlan(vault, result.plan, tables.map((info, i) => signingLookupTable(info, keys[i]!))));
  signal.throwIfAborted();
  return record ? found : { ...found, record: result.run };
}

function failure(error: unknown): Unproven {
  return { ok: false, reason: error instanceof EvidenceError ? error.reason : "unavailable" };
}

/** For agent history. No member or server requests, no persistent or shared response cache. */
export async function verifyRunProposal(input: RunInput): Promise<RunProposalProof> {
  try { return await inspect(input); } catch (error) { return failure(error); }
}

/** Withhold the record unless its locally compiled choice matches the stored vault bytes. */
export async function inspectAgentProposal(input: ProposalInput): Promise<Inspection> {
  try { return await inspect(input); } catch (error) { return failure(error); }
}
