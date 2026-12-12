import { assetKey } from "@opensquadron/agent";
import { FindingSchema, PerpPositionSchema, ProposalViewSchema, SquadronSnapshotSchema, ValuedBalanceSchema } from "@opensquadron/contracts";
import type { Address, Exact, PerpPosition, ProposalView, Reading, SquadronListItem, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import type { AgentView, Policy, TreasuryCard } from "@opensquadron/contracts/agentic";
import { HostToolRefusal } from "@opensquadron/mcp";
import type { ToolContext } from "@opensquadron/mcp";
import { breaches, checkPolicyThreshold, evaluate, evaluateOnChain } from "@opensquadron/policy";
import type { PolicySignature } from "@opensquadron/policy";
import { add, compare, divide, multiply, subtract } from "@opensquadron/risk";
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

export function requireCurrent(reading: Pick<Reading<unknown>, "sourceAt" | "observedAt" | "stale">, now: number) {
  const times = [reading.observedAt, reading.sourceAt ?? reading.observedAt];
  if (reading.stale || times.some(at => !Number.isSafeInteger(at) || at > now + 5_000 || now - at > 60_000)) {
    throw new HostToolRefusal("stale");
  }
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

export async function positionsFor(reader: SquadronReader, snapshot: SquadronSnapshot) {
  const positions = PerpPositionSchema.array().parse(await reader.source.positions(snapshot));
  const seen = new Set<Address>();
  for (const position of positions) {
    if (!snapshot.vaults.some(v => v.address === position.owner) || seen.has(position.account)
      || compare(position.markPrice, "0") <= 0 || compare(position.notionalUsd, "0") <= 0) {
      throw new HostToolRefusal("incomplete");
    }
    seen.add(position.account);
  }
  return positions;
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

/** projectTreasury adds collateral to P&L. Deduct accrued fees once when a venue reports them. */
function afterFees(p: PerpPosition): PerpPosition {
  if (p.accruedFeesUsd === undefined && p.equityUsd === undefined) return p;
  const net = p.accruedFeesUsd === undefined
    ? subtract(p.equityUsd!, p.collateralUsd) : subtract(p.unrealizedPnlUsd, p.accruedFeesUsd);
  if (p.equityUsd !== undefined && compare(p.equityUsd, add(p.collateralUsd, net)) !== 0) {
    throw new HostToolRefusal("incomplete");
  }
  return { ...p, unrealizedPnlUsd: net };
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

async function project(reader: SquadronReader, snapshot: SquadronSnapshot, observedAt: number, policy?: Policy) {
  const [holdings, positions, rows] = await Promise.all([
    reader.source.balances(snapshot), positionsFor(reader, snapshot), reader.source.proposals(snapshot),
  ]);
  requireCurrent({ observedAt, stale: false }, reader.now());
  const balances = currentBalances(snapshot, holdings, reader.now());
  const count = pendingCount(proposalsFor(snapshot, rows));
  const { overview, risk } = projectTreasury(snapshot, balances, positions.map(afterFees), count, observedAt, policy?.monthlySpendUsd);
  const evaluations = policy ? evaluate(policy, { snapshot, risk }) : evaluateOnChain(snapshot);
  return { snapshot, overview, risk, evaluations, positions, policy, observedAt };
}

export async function valuation(reader: SquadronReader, multisig: Address, context: ToolContext) {
  const observedAt = reader.now();
  const snapshot = await withAgent(reader, await memberSnapshot(reader, multisig, context));
  const policy = await verifiedPolicy(reader, snapshot);
  const view = await project(reader, snapshot, observedAt, policy);
  if (reader.activePolicy(multisig)?.policy.hash !== policy?.hash) throw new HostToolRefusal("stale");
  return view;
}

export async function exposure(reader: SquadronReader, multisig: Address, context: ToolContext) {
  const observedAt = reader.now();
  const snapshot = await memberSnapshot(reader, multisig, context);
  const { risk } = await project(reader, snapshot, observedAt);
  return { multisig, navUsd: risk.navUsd, exposure: risk.exposure, observedAt };
}

export async function policies(reader: SquadronReader, multisig: Address, context: ToolContext) {
  const observedAt = reader.now();
  const snapshot = await withAgent(reader, await memberSnapshot(reader, multisig, context));
  const policy = await verifiedPolicy(reader, snapshot);
  // The on-chain checks need no prices, venue accounts or proposal history.
  if (!policy) return { multisig, evaluations: evaluateOnChain(snapshot), observedAt };
  const { evaluations } = await project(reader, snapshot, observedAt, policy);
  if (reader.activePolicy(multisig)?.policy.hash !== policy.hash) throw new HostToolRefusal("stale");
  return { multisig, policy, evaluations, observedAt };
}
export type Valuation = Awaited<ReturnType<typeof valuation>>;

export function treasuryCard(origin: string, view: Valuation): TreasuryCard {
  const { overview, evaluations, risk, observedAt } = view;
  const { navUsd, liquidReservesUsd, pendingCount, monthlySpendUsd, runwayMonths } = overview;
  const allocation = new Map<string, Exact>();
  for (const b of overview.balances) {
    const key = assetKey(b.asset.mint);
    allocation.set(key, add(allocation.get(key) ?? "0", b.valueUsd!));
  }
  if (compare(risk.heldAtVenuesUsd, "0") !== 0) allocation.set("Held at venues", risk.heldAtVenuesUsd);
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
