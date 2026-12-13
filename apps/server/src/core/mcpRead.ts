import { assetKey } from "@opensquadron/agent";
import { FindingSchema, PerpPositionSchema, ProposalViewSchema, SquadronSnapshotSchema, ValuedBalanceSchema } from "@opensquadron/contracts";
import type { Address, Exact, PerpPosition, ProposalView, SquadronListItem, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import type { AgentView, Policy, TreasuryCard } from "@opensquadron/contracts/agentic";
import { HostToolRefusal } from "@opensquadron/mcp";
import type { ToolContext } from "@opensquadron/mcp";
import { breaches, checkPolicyThreshold, evaluate, evaluateOnChain } from "@opensquadron/policy";
import type { PolicySignature } from "@opensquadron/policy";
import { add, compare, divide, multiply, subtract } from "@opensquadron/risk";
import { checkedTime, type PositionRead } from "../routes/read/evidence.ts";
import type { ReadSource } from "../routes/read/index.ts";
import { projectTreasury } from "../routes/read/projections.ts";

export interface SquadronReader {
  source: ReadSource;
  now(): number;
  appOrigin: string;
  readAgent(multisig: Address): Promise<AgentView | null>;
  activePolicy(multisig: Address): { policy: Policy; coSignatures: PolicySignature[] } | null;
}

/** A failed dependency may include a private endpoint or upstream response in its error. */
export async function read<T>(load: () => Promise<T>): Promise<T> {
  try { return await load(); }
  catch (error) {
    if (error instanceof HostToolRefusal) throw error;
    throw new HostToolRefusal("incomplete");
  }
}

export function requireCurrent(reading: Parameters<typeof checkedTime>[0], now: number) {
  try { return checkedTime(reading, now); }
  catch { throw new HostToolRefusal("stale"); }
}

export function beforeRead(context: ToolContext, multisig: Address) {
  context.signal.throwIfAborted();
  context.binding?.assertCurrent();
  if (context.binding && context.binding.multisig !== multisig) throw new HostToolRefusal("incomplete");
}

export async function memberSnapshot(reader: SquadronReader, multisig: Address, context: ToolContext) {
  beforeRead(context, multisig);
  const snapshot = SquadronSnapshotSchema.parse(await reader.source.snapshot(multisig));
  if (snapshot.multisig !== multisig || !snapshot.members.some(member => member.key === context.principal.key)) {
    throw new HostToolRefusal("incomplete");
  }
  return snapshot;
}

/** Chain membership doesn't identify a key's role. Only the host can associate its own key. */
export async function withAgent(reader: SquadronReader, snapshot: SquadronSnapshot) {
  const agent = await reader.readAgent(snapshot.multisig);
  if (!agent) return snapshot;
  if (agent.multisig !== snapshot.multisig) throw new HostToolRefusal("incomplete");
  return {
    ...snapshot,
    members: snapshot.members.map(m => m.key === agent.key ? { ...m, kind: "agent" as const } : m),
  };
}

export function proposalsFor(snapshot: SquadronSnapshot, rows: ProposalView[]) {
  const proposals = ProposalViewSchema.array().parse(rows);
  const seen = new Set<string>();
  for (const p of proposals) {
    if (p.multisig !== snapshot.multisig || !p.read.match || seen.has(p.index)) throw new HostToolRefusal("incomplete");
    if (BigInt(p.index) > BigInt(snapshot.transactionIndex)) throw new HostToolRefusal("stale");
    seen.add(p.index);
  }
  return proposals;
}

function pendingCount(rows: ProposalView[]) {
  return rows.filter(p =>
    (!p.stale && (p.status === "draft" || p.status === "active")) ||
    (p.status === "approved" && (p.kind !== "config" || !p.stale))
  ).length;
}

export async function squadronSummary(reader: SquadronReader, snapshot: SquadronSnapshot): Promise<SquadronListItem> {
  const [rows, health] = await Promise.all([reader.source.proposals(snapshot), reader.source.health(snapshot)]);
  const checks = FindingSchema.array().parse(health);
  if (!checks.length) throw new HostToolRefusal("incomplete");
  const caution = checks.some(f => f.verdict === "review" || f.sources.some(r => {
    try { requireCurrent(r, reader.now()); return false; }
    catch { return true; }
  }));
  return {
    multisig: snapshot.multisig, threshold: snapshot.threshold, memberCount: snapshot.members.length,
    pendingCount: pendingCount(proposalsFor(snapshot, rows)),
    health: checks.some(f => f.verdict === "stop") ? "danger" : caution ? "warn" : "ok",
  };
}

type PortfolioReader = Pick<SquadronReader, "source" | "now">;

async function positionRead(reader: PortfolioReader, snapshot: SquadronSnapshot, started: number): Promise<PositionRead> {
  const source = reader.source;
  const result = source.positionsWithEvidence
    ? await source.positionsWithEvidence(snapshot)
    : { positions: await source.positions(snapshot), observedAt: started };
  const positions = PerpPositionSchema.array().parse(result.positions);
  const seen = new Map<Address, PerpPosition[]>();
  for (const position of positions) {
    const prior = seen.get(position.account) ?? [];
    // Different Phoenix and Percolator markets can share one margin account and its collateral.
    if (!snapshot.vaults.some(v => v.address === position.owner)
      || prior.some(p => (position.venue !== "phoenix" && position.venue !== "percolator")
        || p.venue !== position.venue || p.symbol === position.symbol
        || p.owner !== position.owner || compare(p.collateralUsd, position.collateralUsd) !== 0)
      || compare(position.markPrice, "0") <= 0 || compare(position.notionalUsd, "0") <= 0) {
      throw new HostToolRefusal("incomplete");
    }
    prior.push(position);
    seen.set(position.account, prior);
  }
  return { ...result, positions };
}

export async function positionsFor(reader: PortfolioReader, snapshot: SquadronSnapshot, started = reader.now()) {
  const result = await positionRead(reader, snapshot, started);
  const finished = reader.now();
  requireCurrent({ observedAt: started }, finished);
  requireCurrent(result, finished);
  for (const idle of result.idleEquity ?? []) requireCurrent(idle, finished);
  return result.positions;
}

export function currentBalances(snapshot: SquadronSnapshot, rows: ValuedBalance[], now: number) {
  const balances = ValuedBalanceSchema.array().parse(rows);
  for (const b of balances) {
    if (!b.price || compare(b.price.value, "0") <= 0 || b.holder !== "vault"
      || !snapshot.vaults.some(v => v.index === b.vaultIndex && v.address === b.owner)) {
      throw new HostToolRefusal("incomplete");
    }
    requireCurrent(b.price, now);
  }
  return balances;
}

/** Never substitute a pending policy or an old quorum after a member or threshold change. */
async function verifiedPolicy(reader: SquadronReader, snapshot: SquadronSnapshot) {
  const multisig = snapshot.multisig;
  const record = reader.activePolicy(multisig);
  if (!record) return undefined;
  const approval = await checkPolicyThreshold(record.policy, { multisig, snapshot, coSignatures: record.coSignatures });
  if (!approval.ok) throw new HostToolRefusal("stale");
  return approval.policy;
}

/** For an already authorized snapshot. Both assistant adapters must agree on the same account evidence. */
export async function projectHoldings(reader: PortfolioReader, snapshot: SquadronSnapshot, started: number, monthlySpendUsd?: Exact) {
  const source = reader.source;
  const [holdings, venue, rows] = await Promise.all([
    source.balancesWithEvidence ? source.balancesWithEvidence(snapshot)
      : source.balances(snapshot).then(balances => ({ balances, observedAt: started })),
    positionRead(reader, snapshot, started), source.proposals(snapshot),
  ]);
  // Prices can arrive after the snapshot. Check all contributing observations
  // together once the last dependency has returned, including zero balances.
  const observedAt = reader.now();
  const idleEquity = venue.idleEquity ?? [];
  const oldestRead = Math.min(requireCurrent({ observedAt: started }, observedAt),
    requireCurrent(holdings, observedAt), requireCurrent(venue, observedAt),
    ...idleEquity.map(row => requireCurrent(row, observedAt)));
  const balances = currentBalances(snapshot, holdings.balances, observedAt);
  const oldestAt = balances.reduce((at, b) => Math.min(at, b.price!.observedAt, b.price!.sourceAt ?? at), oldestRead);
  const count = pendingCount(proposalsFor(snapshot, rows));
  const { positions } = venue;
  const { overview, risk } = projectTreasury(snapshot, balances, positions, count, observedAt, monthlySpendUsd, idleEquity);
  return { snapshot, overview, risk, positions, idleEquity, observedAt, oldestAt };
}

async function project(reader: SquadronReader, snapshot: SquadronSnapshot, started: number, policy?: Policy) {
  const view = await projectHoldings(reader, snapshot, started, policy?.monthlySpendUsd);
  const evaluations = policy ? evaluate(policy, { snapshot, risk: view.risk }) : evaluateOnChain(snapshot);
  return { ...view, evaluations, policy };
}

export async function valuation(reader: SquadronReader, multisig: Address, context: ToolContext) {
  const started = reader.now();
  const snapshot = await withAgent(reader, await memberSnapshot(reader, multisig, context));
  const policy = await verifiedPolicy(reader, snapshot);
  const view = await project(reader, snapshot, started, policy);
  if (reader.activePolicy(multisig)?.policy.hash !== policy?.hash) throw new HostToolRefusal("stale");
  return view;
}

export async function exposure(reader: SquadronReader, multisig: Address, context: ToolContext) {
  const started = reader.now();
  const snapshot = await memberSnapshot(reader, multisig, context);
  const { risk, observedAt } = await project(reader, snapshot, started);
  return { multisig, navUsd: risk.navUsd, exposure: risk.exposure, observedAt };
}

export async function policies(reader: SquadronReader, multisig: Address, context: ToolContext) {
  const started = reader.now();
  const snapshot = await withAgent(reader, await memberSnapshot(reader, multisig, context));
  const policy = await verifiedPolicy(reader, snapshot);
  // The on-chain checks need no prices, venue accounts or proposal history.
  if (!policy) {
    const observedAt = reader.now();
    requireCurrent({ observedAt: started }, observedAt);
    return { multisig, evaluations: evaluateOnChain(snapshot), observedAt };
  }
  const { evaluations, observedAt } = await project(reader, snapshot, started, policy);
  if (reader.activePolicy(multisig)?.policy.hash !== policy.hash) throw new HostToolRefusal("stale");
  return { multisig, policy, evaluations, observedAt };
}
export type Valuation = Awaited<ReturnType<typeof valuation>>;

export function treasuryCard(origin: string, view: Omit<Valuation, "policy">): TreasuryCard {
  const { overview, evaluations, risk, observedAt } = view;
  const { navUsd, liquidReservesUsd, pendingCount, monthlySpendUsd, runwayMonths } = overview;
  const allocation = new Map<string, Exact>();
  for (const b of overview.balances) {
    const key = assetKey(b.asset.mint);
    allocation.set(key, add(allocation.get(key) ?? "0", b.valueUsd!));
  }
  // Keep signed balances visible even when two vaults offset each other to zero.
  let activeEquity = risk.heldAtVenuesUsd;
  for (const idle of view.idleEquity) {
    const vault = view.snapshot.vaults.find(v => v.address === idle.owner)!;
    const label = compare(idle.valueUsd, "0") < 0 ? "Phoenix debt" : "Phoenix margin";
    allocation.set(`${label} · vault ${vault.index}`, idle.valueUsd);
    activeEquity = subtract(activeEquity, idle.valueUsd);
  }
  if (compare(activeEquity, "0") !== 0) allocation.set("Held at venues", activeEquity);
  const multisig = view.snapshot.multisig;
  return {
    kind: "treasury", multisig, navUsd, liquidReservesUsd, pendingCount, observedAt,
    ...(monthlySpendUsd !== undefined && { monthlySpendUsd }), ...(runwayMonths !== undefined && { runwayMonths }),
    breaches: breaches(evaluations), link: `${origin}/s/${multisig}`,
    allocation: Array.from(allocation, ([asset, valueUsd]) => ({
      asset, valueUsd, sharePct: compare(navUsd, "0") > 0
        ? divide(multiply(valueUsd, "100"), navUsd, { places: 8, rounding: "halfEven" }) : "0",
    })),
  };
}
