/**
 * Stored squadron data for local mode and the read handlers that serve it.
 *
 * The data is the stored squadron snapshot: the contract fixtures for its treasury, risk,
 * policy, positions and proposals. Every value is parsed through the frozen contract schemas before
 * it is served. A live read source (the server's read path) is supplied through `createLocalHost`
 * instead of this one; local mode never writes, so draft and submit tools refuse here.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { PerpPositionSchema, ProposalViewSchema, SquadronSnapshotSchema } from "@opensquadron/contracts";
import type { Address, PerpPosition, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { PolicySchema, ProposalCardSchema, RiskCardSchema, TreasuryCardSchema, worstVerdict } from "@opensquadron/contracts/agentic";
import type { Policy, ProposalCard, RiskCard, ToolName, TreasuryCard } from "@opensquadron/contracts/agentic";
import { isConfigRecord } from "@opensquadron/decode";
import { checkAgentConfigProposal } from "@opensquadron/intel";
import { displayAction, proposalTitle } from "../tools/index.ts";
import { compare } from "@opensquadron/risk";
import type { ToolHandlers } from "../tools/index.ts";
import type { LocalRecording } from "../tools/server.ts";

export const OFFLINE_NOTICE = "Offline example. These saved readings and proposals do not update.";

export interface LocalSquadronData {
  snapshot: SquadronSnapshot;
  treasury: TreasuryCard;
  risk: RiskCard;
  policy: Policy;
  positions: PerpPosition[];
  proposals: ProposalView[];
  proposalCards: ProposalCard[];
}

function byAgent(snapshot: SquadronSnapshot, row: ProposalView): boolean {
  return !isConfigRecord(row) && snapshot.members.some(m => m.key === row.creator && m.kind === "agent");
}

function obsoleteSettings(row: ProposalView): boolean {
  return row.kind === "config" && row.stale &&
    (row.status === "active" || row.status === "approved" || row.status === "draft");
}

function matchesCard(row: ProposalView, card: ProposalCard) {
  return row.read.match && row.multisig === card.multisig && row.index === card.index &&
    row.creator === card.creator && row.status === card.status && row.kind === card.proposalKind &&
    isDeepStrictEqual(row.actions, card.actions) && isDeepStrictEqual(row.flags, card.flags) &&
    row.approved.length === card.approvals.approved && row.rejected.length === card.approvals.rejected &&
    row.threshold === card.approvals.threshold;
}

/** Local recordings do not include the creation transaction or the roster at creation. */
function recordedSettings(card: ProposalCard, row: ProposalView, snapshot: SquadronSnapshot) {
  card.byAgent = byAgent(snapshot, row);
  delete card.runId;
  if (!isConfigRecord(row)) return;
  delete card.executableAt;
  card.findings = card.findings.filter(f => !["agent.configProposal", "proposal.attribution", "proposal.stale", "policy.agentRun"].includes(f.check));
  card.findings.push(checkAgentConfigProposal(row, snapshot));
  if (obsoleteSettings(row)) {
    card.findings.push({
      check: "proposal.stale", title: "These settings can no longer be applied.", verdict: "review",
      inputs: { obsoleteConfig: "true" }, sources: [],
    });
  }
  // A legacy projection cannot be converted into original terms without the transaction bytes.
  if (!card.actions.length || card.actions.some(a => a.kind !== "config" || a.before !== "")) {
    card.actions = [];
    card.findings.push({
      check: "proposal.incomplete", title: "Original settings details are unavailable in this recording.",
      verdict: "review", inputs: {}, sources: [],
    });
  }
  card.verdict = card.flags.some(f => f.severity === "danger") ? "stop" : worstVerdict(card.findings);
}

async function fixture(path: string): Promise<unknown> {
  const url = import.meta.resolve(`@opensquadron/contracts/fixtures/${path}`);
  return JSON.parse(await readFile(fileURLToPath(url), "utf8"));
}

/** Loads and validates the stored squadron. */
export async function loadStoredSquadron(): Promise<LocalSquadronData> {
  const [snapshot, positions, proposals, treasury, risk, policy, proposalCard] = await Promise.all([
    fixture("core/snapshot.json"), fixture("core/positions.json"), fixture("core/proposals.json"),
    fixture("agentic/card-treasury.json"), fixture("agentic/card-risk.json"),
    fixture("agentic/policy.json"), fixture("agentic/card-proposal.json"),
  ]);
  const data: LocalSquadronData = {
    snapshot: SquadronSnapshotSchema.parse(snapshot),
    positions: PerpPositionSchema.array().parse(positions),
    proposals: ProposalViewSchema.array().parse(proposals),
    treasury: TreasuryCardSchema.parse(treasury),
    risk: RiskCardSchema.parse(risk),
    policy: PolicySchema.parse(policy),
    proposalCards: [ProposalCardSchema.parse(proposalCard)],
  };
  const address = data.snapshot.multisig;
  if ([data.treasury.multisig, data.risk.multisig, ...data.proposals.map(p => p.multisig), ...data.proposalCards.map(p => p.multisig)]
    .some(m => m !== address)) throw new Error("Stored squadron data names more than one squadron");
  if (new Set(data.proposals.map(p => p.index)).size !== data.proposals.length
    || data.positions.some(p => !data.snapshot.vaults.some(v => v.address === p.owner))) {
    throw new Error("Inconsistent stored squadron");
  }
  // An offline example must never offer an actionable link to a real deployment.
  const identifier = `urn:opensquadron:example:${address}`;
  data.treasury.name = `Offline example · ${data.treasury.name ?? "Treasury"}`;
  data.treasury.link = identifier;
  data.risk.link = identifier + ":risk";
  data.treasury.pendingCount = data.proposals.filter(p =>
    (!p.stale && (p.status === "draft" || p.status === "active")) ||
    (p.status === "approved" && (p.kind !== "config" || !p.stale))
  ).length;
  for (const card of data.proposalCards) {
    const row = data.proposals.find(p => p.index === card.index);
    if (!row || !matchesCard(row, card)) throw new Error("Inconsistent recorded proposal");
    card.link = identifier + ":proposal:" + card.index;
    card.byAgent = byAgent(data.snapshot, row);
    // There is no creation transaction or service run record to corroborate the recorded memo.
    delete card.runId;
    card.findings = card.findings.filter(f => f.check !== "policy.agentRun");
    card.findings.push({
      check: "proposal.recorded", title: "This offline example cannot verify a current proposal or agent run.",
      verdict: "review", inputs: {}, sources: [],
    });
    card.verdict = worstVerdict(card.findings);
  }
  return data;
}

const WRITE_TOOLS = ["draft_transfer", "draft_swap", "draft_perp_order", "submit_proposal"] as const satisfies readonly ToolName[];

const recordings = new WeakMap<ToolHandlers, LocalRecording>();

/** Keep recorded data labeled even when a developer constructs a custom local host. */
export function recordingFor(handlers: ToolHandlers): LocalRecording | undefined {
  return recordings.get(handlers);
}

export function recordedExamples(data: LocalSquadronData) {
  const indexes = data.proposalCards.map(c => c.index).join(", ");
  const hedge = data.risk.hedge;
  return {
    proposal: indexes ? `Recorded proposal analysis is available for index ${indexes}.` : "No analysis is recorded.",
    hedge: hedge ? `The saved hedge uses ${hedge.symbol} and a target of ${hedge.after.hedgePct}%.` : "No hedge is recorded.",
  };
}

/** The default member the session speaks for: the first member who can vote. */
export function defaultMember(data: LocalSquadronData): Address {
  const member = data.snapshot.members.find(m => m.vote) ?? data.snapshot.members[0];
  if (!member) throw new Error("The stored squadron has no members");
  return member.key;
}

/** Read handlers over the stored data. Write tools refuse: local mode holds the read scope only. */
export function createStoredHandlers(data: LocalSquadronData): ToolHandlers {
  const squadron = data.snapshot.multisig;
  const observedAt = data.treasury.observedAt;
  const same = (multisig: string) => { if (multisig !== squadron) throw new Error("Unknown squadron"); };
  const refuse = async () => { throw new Error("Local mode is read only"); };
  const read: Omit<ToolHandlers, (typeof WRITE_TOOLS)[number]> = {
    async list_squadrons() {
      return { structuredContent: { squadrons: [{
        multisig: squadron,
        ...(data.treasury.name ? { name: data.treasury.name } : {}),
        threshold: data.snapshot.threshold, memberCount: data.snapshot.members.length,
        navUsd: data.treasury.navUsd, pendingCount: data.treasury.pendingCount,
        health: data.treasury.breaches.length > 0 ? "warn" : "ok",
      }] } };
    },
    async get_treasury({ multisig }) { same(multisig); return { structuredContent: structuredClone(data.treasury) }; },
    async get_positions({ multisig }) {
      same(multisig);
      return { structuredContent: { multisig, positions: structuredClone(data.positions), observedAt } };
    },
    async get_exposure({ multisig }) {
      same(multisig);
      return { structuredContent: { multisig, navUsd: data.treasury.navUsd, exposure: structuredClone(data.risk.exposure), observedAt } };
    },
    async list_proposals({ multisig, status, limit }) {
      same(multisig);
      const rows = data.proposals
        .filter(p => status === undefined || p.status === status)
        .toSorted((a, b) => b.statusAt - a.statusAt)
        .slice(0, limit ?? 20)
        .map(p => {
          const title = proposalTitle(p.actions, p.kind);
          return {
            index: p.index, status: p.status, kind: p.kind,
            title: obsoleteSettings(p) ? "No longer executable · " + title : p.stale && p.kind !== "config" ? "Stale · " + title : title,
            creator: p.creator, byAgent: byAgent(data.snapshot, p),
            approvals: p.approved.length, threshold: p.threshold, flags: p.flags.map(f => f.code), statusAt: p.statusAt,
          };
        });
      return { structuredContent: { multisig, proposals: rows } };
    },
    async analyze_proposal({ multisig, index }) {
      same(multisig);
      const card = data.proposalCards.find(c => c.index === index);
      if (!card) throw new Error("This proposal has no stored analysis");
      const copy = structuredClone(card);
      if (copy.proposalKind === "config") {
        const row = data.proposals.find(p => p.index === index);
        if (!row || row.multisig !== multisig || !matchesCard(row, copy)) throw new Error("Inconsistent recorded settings");
        recordedSettings(copy, row, data.snapshot);
      }
      copy.actions = copy.actions.map(displayAction);
      return { structuredContent: copy };
    },
    async get_policies({ multisig }) {
      same(multisig);
      return { structuredContent: { multisig, policy: structuredClone(data.policy), evaluations: structuredClone(data.risk.evaluations), observedAt } };
    },
    async check_compliance({ multisig }) {
      same(multisig);
      const { hedge: _hedge, ...card } = structuredClone(data.risk);
      return { structuredContent: card };
    },
    async simulate_hedge({ multisig, symbol, targetHedgePct }) {
      same(multisig);
      // The stored data holds one hedge simulation; any other request needs the live read path.
      const hedge = data.risk.hedge;
      if (!hedge || hedge.symbol !== symbol || compare(hedge.after.hedgePct, targetHedgePct) !== 0) {
        throw new Error("This hedge has no stored simulation");
      }
      return { structuredContent: structuredClone(data.risk) };
    },
  };
  const handlers: ToolHandlers = { ...read, draft_transfer: refuse, draft_swap: refuse, draft_perp_order: refuse, submit_proposal: refuse };
  const examples = recordedExamples(data);
  recordings.set(handlers, {
    notice: OFFLINE_NOTICE,
    descriptions: {
      list_squadrons: "Find the saved squadron and its address. Use that address for the other tools.",
      get_treasury: "Read saved vault values, reserves and pending proposal count.",
      get_positions: "List recorded venue positions and their settlement status.",
      get_exposure: "Compare recorded spot and perpetual exposure by asset.",
      list_proposals: "List saved proposals, newest first. Filter by status if needed.",
      analyze_proposal: examples.proposal,
      get_policies: "Read the example policy and its recorded evaluations.",
      check_compliance: "Check the recorded policy findings.",
      simulate_hedge: examples.hedge,
    },
  });
  return handlers;
}
