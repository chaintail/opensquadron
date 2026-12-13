import type { Address, Finding, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { runIdFromMemo, worstVerdict } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord, ProposalCard, ProposalListItem, RiskCard } from "@opensquadron/contracts/agentic";
import { isConfigRecord } from "@opensquadron/decode";
import { displayAction, HostToolRefusal, proposalTitle } from "@opensquadron/mcp";
import type { ToolContext } from "@opensquadron/mcp";
import { calculateTreasuryValuation } from "@opensquadron/risk";
import type { McpServices } from "../mcp-host/endpoint/index.ts";
import { decodeProposalView, MAX_AGE_MS, proposalFindings, readIntelTreasury, UnsupportedProposal } from "../routes/intel/index.ts";
import type { IntelSource, IntelTokenClients } from "../routes/intel/index.ts";
import { prepareDraft } from "./mcpDraft.ts";
import type { DraftReader } from "./mcpDraft.ts";
import { simulateHedge } from "./mcpHedge.ts";
import {
  exposure, memberSnapshot, policies, positionsFor, proposalsFor, read, requireCurrent, squadronSummary, treasuryCard, valuation, withAgent,
} from "./mcpRead.ts";
import type { Valuation } from "./mcpRead.ts";

export interface HostedTools extends DraftReader {
  intel: IntelSource;
  tokens?: IntelTokenClients;
  discover(wallet: Address, signal: AbortSignal): Promise<Address[]>;
  readRun(multisig: Address, id: string): AgentRunRecord | null;
  readProposalRun?(multisig: Address, index: string): AgentRunRecord | null;
}

function isAgent(snapshot: SquadronSnapshot, proposal: ProposalView): boolean {
  // Membership and a service run ID today cannot establish a former role.
  return !isConfigRecord(proposal) && snapshot.members.some(m => m.kind === "agent" && m.key === proposal.creator);
}

function obsoleteSettings(row: ProposalView): boolean {
  return row.kind === "config" && row.stale &&
    (row.status === "draft" || row.status === "active" || row.status === "approved");
}

function runFor(reader: HostedTools, proposal: ProposalView) {
  // Squads accounts do not retain the creation memo. Do not override an explicit conflicting memo.
  const id = runIdFromMemo(proposal.memo);
  if (proposal.memo !== undefined && !id) return undefined;
  const run = id ? reader.readRun(proposal.multisig, id) : reader.readProposalRun?.(proposal.multisig, proposal.index);
  return run?.multisig === proposal.multisig && (!id || run.runId === id) && run.status === "proposed"
    && run.proposal?.index === proposal.index ? run.runId : undefined;
}

async function listItem(reader: HostedTools, snapshot: SquadronSnapshot, row: ProposalView): Promise<ProposalListItem> {
  // The raw Squads listing has no actions. A failed decode must stay visible as such.
  const view = row.actions.length ? row : await decodeProposalView(reader.rpc, snapshot, row).catch(() => undefined);
  const title = proposalTitle(view?.actions ?? [], row.kind);
  return {
    index: row.index, status: row.status, kind: row.kind,
    title: obsoleteSettings(row) ? "No longer executable · " + title : row.stale && row.kind !== "config" ? "Stale · " + title : title,
    creator: row.creator, byAgent: isAgent(snapshot, row), approvals: row.approved.length,
    threshold: row.threshold, flags: (view ?? row).flags.map(f => f.code), statusAt: row.statusAt,
  };
}

async function analyze(reader: HostedTools, multisig: Address, index: string, context: ToolContext): Promise<ProposalCard> {
  const observedAt = reader.now();
  const state = await memberSnapshot(reader, multisig, context);
  const proposal = await reader.intel.proposal(state, index).catch(async error => {
    if (!(error instanceof UnsupportedProposal)) throw error;
    // Keep a verified unsupported proposal visible. It has no decoded actions to evaluate.
    const row = proposalsFor(state, await reader.source.proposals(state)).find(p => p.index === index);
    return row ? { ...row, actions: [] } : null;
  });
  if (!proposal || proposal.index !== index || proposal.multisig !== multisig) throw new HostToolRefusal("incomplete");
  const [snapshot, history, treasury] = await Promise.all([
    withAgent(reader, state),
    reader.intel.history(state).catch(() => undefined),
    readIntelTreasury(reader.source, state, observedAt, () => reader.now()).catch(() => undefined),
  ]);
  const rows = history ? proposalsFor(snapshot, history.proposals) : [];
  const missingHistory = !history || history.unreadable > 0;
  const findings: Finding[] = proposal.actions.length ? await proposalFindings({
    snapshot, proposal, treasury, market: reader.market, tokens: reader.tokens,
    now: observedAt, clock: () => reader.now(), maxAgeMs: MAX_AGE_MS, scope: "innerAsVault",
    history: { value: rows, source: "chain", observedAt, slot: snapshot.slot, stale: missingHistory },
  }) : [];
  function finding(check: string, title: string, verdict: Finding["verdict"] = "review") {
    findings.push({ check, title, verdict, inputs: {}, sources: [] });
  }
  if (!findings.length || !proposal.actions.length) finding("proposal.incomplete", "No complete set of decoded checks is available.");
  if (obsoleteSettings(proposal)) {
    findings.push({
      check: "proposal.stale", title: "These settings can no longer be applied.", verdict: "review",
      inputs: { obsoleteConfig: "true" }, sources: [],
    });
  } else if ((proposal.stale && proposal.kind !== "config") || BigInt(index) > BigInt(snapshot.transactionIndex)) {
    finding("proposal.stale", "This proposal needs a fresh status check.");
  }
  // A zero payment share on a non-transfer says nothing about the quality of account data.
  try {
    if (!treasury) throw new Error("Unavailable treasury");
    const finished = reader.now();
    requireCurrent(treasury, finished);
    calculateTreasuryValuation(snapshot, treasury.balances, treasury.positions, finished, {}, undefined, treasury.idleEquity);
  } catch {
    finding("balances.unavailable", "Fresh vault balances or net venue equity are unavailable.");
  }
  if (missingHistory) finding("history.unavailable", "Some proposal history could not be read.");
  if (proposal.flags.some(flag => flag.severity === "danger") || proposal.actions.some(a => a.kind === "unknown")) {
    finding("proposal.unsafe", "Resolve the flagged or unknown instructions before continuing.", "stop");
  } else if (proposal.flags.some(flag => flag.severity === "warn")) {
    finding("proposal.flagged", "Review the flagged actions in OpenSquadron.");
  }
  const byAgent = isAgent(snapshot, proposal);
  const runId = byAgent ? runFor(reader, proposal) : undefined;
  if (runId) finding("proposal.attribution", "The service reports this agent run. Verify the creation transaction and plan in OpenSquadron.");
  return {
    kind: "proposal", multisig, index, status: proposal.status, proposalKind: proposal.kind,
    creator: proposal.creator, byAgent, ...(runId && { runId }),
    actions: proposal.actions.map(displayAction), flags: proposal.flags, verdict: worstVerdict(findings),
    findings: findings.map(f => ({ ...f, sources: f.sources.map(({ endpoint: _endpoint, ...source }) => source) })),
    approvals: { approved: proposal.approved.length, rejected: proposal.rejected.length, threshold: proposal.threshold },
    ...(proposal.executableAt !== undefined && !isConfigRecord(proposal) && { executableAt: proposal.executableAt }),
    link: `${reader.appOrigin}/s/${multisig}/proposals/${index}`, observedAt,
  };
}

function riskCard(reader: HostedTools, view: Valuation): RiskCard {
  const multisig = view.snapshot.multisig;
  return {
    kind: "risk", multisig, evaluations: view.evaluations, exposure: view.risk.exposure,
    link: `${reader.appOrigin}/s/${multisig}/risk`, observedAt: view.observedAt,
  };
}

/** Only public projections and wallet review links. This dependency set has no agent runner or signer. */
export function createHostedTools(reader: HostedTools): McpServices {
  return {
    list_squadrons: (_input, context) => read(async () => {
      // Hosted consent covers one address. Do not discover or read other memberships in the first place.
      const addresses = context.binding ? [context.binding.multisig]
        : await reader.discover(context.principal.key, context.signal);
      const squadrons = [];
      for (const multisig of new Set(addresses)) {
        const snapshot = await memberSnapshot(reader, multisig, context);
        squadrons.push(await squadronSummary(reader, snapshot));
      }
      return { structuredContent: { squadrons } };
    }),
    get_treasury: ({ multisig }, context) => read(async () => ({
      structuredContent: treasuryCard(reader.appOrigin, await valuation(reader, multisig, context)),
    })),
    get_positions: ({ multisig }, context) => read(async () => {
      const started = reader.now();
      const snapshot = await memberSnapshot(reader, multisig, context);
      const positions = await positionsFor(reader, snapshot, started);
      return { structuredContent: { multisig, positions, observedAt: reader.now() } };
    }),
    get_exposure: ({ multisig }, context) => read(async () => ({
      structuredContent: await exposure(reader, multisig, context),
    })),
    list_proposals: ({ multisig, status, limit }, context) => read(async () => {
      const state = await memberSnapshot(reader, multisig, context);
      const [snapshot, rows] = await Promise.all([withAgent(reader, state), reader.source.proposals(state)]);
      const selected = proposalsFor(snapshot, rows).filter(p => !status || p.status === status).slice(0, limit ?? 20);
      const proposals = [];
      for (const row of selected) {
        context.signal.throwIfAborted();
        proposals.push(await listItem(reader, snapshot, row));
      }
      return { structuredContent: { multisig, proposals } };
    }),
    analyze_proposal: ({ multisig, index }, context) => read(async () => ({
      structuredContent: await analyze(reader, multisig, index, context),
    })),
    get_policies: ({ multisig }, context) => read(async () => ({
      structuredContent: await policies(reader, multisig, context),
    })),
    check_compliance: ({ multisig }, context) => read(async () => ({
      structuredContent: riskCard(reader, await valuation(reader, multisig, context)),
    })),
    simulate_hedge: (input, context) => read(async () => {
      const view = await valuation(reader, input.multisig, context);
      const hedge = await simulateHedge(reader, view, input);
      return { structuredContent: { ...riskCard(reader, view), hedge, link: `${reader.appOrigin}/s/${input.multisig}/hedge` } };
    }),
    draft_transfer: (args, context) => read(() => prepareDraft(reader, { tool: "draft_transfer", args }, context)),
    draft_swap: (args, context) => read(() => prepareDraft(reader, { tool: "draft_swap", args }, context)),
    draft_perp_order: (args, context) => read(() => prepareDraft(reader, { tool: "draft_perp_order", args }, context)),
    // MCP-02 handles wallet-only confirmation, including expiry and one-time capability consumption.
    // A legacy/injected agent submission cannot be silently converted into a new authorization.
    async submitProposal() { throw new HostToolRefusal("invalidDraft"); },
  };
}
