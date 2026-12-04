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
import { PerpPositionSchema, ProposalViewSchema, SquadronSnapshotSchema } from "@opensquadron/contracts";
import type { Address, PerpPosition, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { PolicySchema, ProposalCardSchema, RiskCardSchema, TreasuryCardSchema } from "@opensquadron/contracts/agentic";
import type { Policy, ProposalCard, RiskCard, ToolName, TreasuryCard } from "@opensquadron/contracts/agentic";
import { describe } from "@opensquadron/decode";
import { compare } from "@opensquadron/risk";
import type { ToolHandlers } from "../tools/index.ts";

export interface LocalSquadronData {
  snapshot: SquadronSnapshot;
  treasury: TreasuryCard;
  risk: RiskCard;
  policy: Policy;
  positions: PerpPosition[];
  proposals: ProposalView[];
  proposalCards: ProposalCard[];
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
  return data;
}

const WRITE_TOOLS = ["draft_transfer", "draft_swap", "draft_perp_order", "submit_proposal"] as const satisfies readonly ToolName[];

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
        .map(p => ({
          index: p.index, status: p.status, kind: p.kind,
          title: p.actions[0] ? describe(p.actions[0]).title : "Empty proposal",
          creator: p.creator, byAgent: data.snapshot.members.some(m => m.key === p.creator && m.kind === "agent"),
          approvals: p.approved.length, threshold: p.threshold, flags: p.flags.map(f => f.code), statusAt: p.statusAt,
        }));
      return { structuredContent: { multisig, proposals: rows } };
    },
    async analyze_proposal({ multisig, index }) {
      same(multisig);
      const card = data.proposalCards.find(c => c.index === index);
      if (!card) throw new Error("This proposal has no stored analysis");
      return { structuredContent: structuredClone(card) };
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
  return { ...read, ...Object.fromEntries(WRITE_TOOLS.map(name => [name, refuse])) } as unknown as ToolHandlers;
}
