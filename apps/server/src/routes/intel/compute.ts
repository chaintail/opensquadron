import type { Address, DecodedAction, Exact, Finding, PoolLiquidity, ProposalView, Reading, SimulationCheck, SquadronSnapshot, UnixMs, ValuedBalance, VerifiedRead } from "@opensquadron/contracts";
import { checkMarket, checkProposal } from "@opensquadron/intel";
import type { PriceReading } from "@opensquadron/intel";
import { keylessAsset, WRAPPED_SOL_MINT } from "@opensquadron/market";
import { calculateNav, compare, divide, multiply, sum, valueBalance } from "@opensquadron/risk";

/** Market data the checks read. A provider failure is an absent answer; the checks turn it into Review. */
export interface IntelMarket {
  prices(mints: (Address | "SOL")[]): Promise<Record<string, PriceReading>>;
  pools(mint: Address): Promise<PoolLiquidity[]>;
}

export interface IntelInputs {
  snapshot: SquadronSnapshot;
  proposal: ProposalView;
  /** Decoded proposals of the squadron's recent window. `stale` is set when any of them could not be read. */
  history: Reading<ProposalView[]>;
  /** Valued vault balances, when they could be read completely. */
  balances?: readonly ValuedBalance[];
  market: IntelMarket;
  now: UnixMs;
  maxAgeMs: number;
  scope: SimulationCheck["scope"];
  toleranceBps?: number;
}

/** Credentials can sit in an endpoint's path or query. Findings carry the origin only. */
export function publicOrigin(endpoint: string): string {
  try { return new URL(endpoint).origin; } catch { return "invalid-endpoint"; }
}

export function publicRead(read: VerifiedRead): VerifiedRead {
  return { ...read, endpoints: [publicOrigin(read.endpoints[0]), publicOrigin(read.endpoints[1])], accounts: read.accounts.map((a) => ({ ...a })) };
}

type Transfer = Extract<DecodedAction, { kind: "transfer" }>;

/**
 * The whole proposal's outgoing payments as a percentage of the vault NAV, priced at the same readings
 * the NAV uses. Rounded up to four places so a share is never understated. Absent when a payment's asset
 * or the NAV has no valuation: a missing valuation is never a zero.
 */
export function treasuryShare(actions: readonly DecodedAction[], balances: readonly ValuedBalance[] | undefined, snapshot: SquadronSnapshot, now: UnixMs): Reading<Exact> | undefined {
  const payments = actions.filter((a): a is Transfer => a.kind === "transfer");
  if (payments.length === 0) return { value: "0", source: "chain", observedAt: now, slot: snapshot.slot, stale: false };
  if (!balances || balances.length === 0) return undefined;
  const prices = new Map<string, Reading<Exact>>();
  for (const b of balances) if (b.price && !prices.has(b.asset.mint)) prices.set(b.asset.mint, b.price);
  const priced: Reading<Exact>[] = [];
  const outflows: Exact[] = [];
  for (const payment of payments) {
    const price = prices.get(payment.asset.mint);
    if (!price || compare(price.value, "0") <= 0) return undefined;
    priced.push(price);
    outflows.push(multiply(payment.amount, price.value));
  }
  let nav: Exact;
  try { nav = calculateNav(balances.map(valueBalance)); } catch { return undefined; }
  if (compare(nav, "0") <= 0) return undefined;
  const share = divide(multiply(sum(outflows), "100"), nav, { places: 4, rounding: "ceil" });
  const oldest = priced.reduce((a, b) => Math.min(a, b.sourceAt === undefined ? b.observedAt : Math.min(b.observedAt, b.sourceAt)), now);
  return { value: share, source: "chain", observedAt: oldest, slot: snapshot.slot, stale: priced.some((p) => p.stale) };
}

/** The reference key a perp market maps to: SOL, or the mint of the other assets the keyless readers know. */
export function perpReferenceKey(market: string): Address | "SOL" | undefined {
  const base = market.toUpperCase().replace(/[-_/ ]?(PERP|USDC|USD)$/, "");
  const asset = keylessAsset(base);
  if (!asset) return undefined;
  return asset.symbol === "SOL" ? "SOL" : asset.mint;
}

async function attempt<T>(load: () => Promise<T>): Promise<T | undefined> {
  try { return await load(); } catch { return undefined; }
}

/** Every finding for one proposal: the transaction checks, then the market checks for its swaps and perp orders. */
export async function proposalFindings(input: IntelInputs): Promise<Finding[]> {
  const { proposal, snapshot, now } = input;
  const read = publicRead(proposal.read);
  const view: ProposalView = { ...proposal, read };
  const sources: Reading<string>[] = [
    { value: `proposal ${proposal.index} is ${proposal.status}`, source: "chain", observedAt: now, slot: snapshot.slot, stale: false, endpoint: read.endpoints[0] },
    { value: `squadron snapshot at slot ${snapshot.slot}`, source: "chain", observedAt: now, slot: snapshot.slot, stale: false, endpoint: read.endpoints[0] },
  ];
  const share = treasuryShare(proposal.actions, input.balances, snapshot, now);
  const findings = checkProposal({
    proposal: view, snapshot, history: input.history, ...(share ? { treasurySharePct: share } : {}),
    sources, now, maxAgeMs: input.maxAgeMs, scope: input.scope,
  });

  const swaps = proposal.actions.filter((a): a is Extract<DecodedAction, { kind: "swap" }> => a.kind === "swap");
  const perps = proposal.actions.filter((a): a is Extract<DecodedAction, { kind: "perp.open" | "perp.close" }> => a.kind === "perp.open" || a.kind === "perp.close");
  if (swaps.length === 0 && perps.length === 0) return findings;

  const wanted = new Set<Address | "SOL">();
  for (const s of swaps) { wanted.add(s.sell.mint); wanted.add(s.buy.mint); }
  const references = new Map<string, Address | "SOL">();
  for (const p of perps) {
    const key = perpReferenceKey(p.market);
    if (key) { references.set(p.market, key); wanted.add(key); }
  }
  const prices = (await attempt(() => input.market.prices([...wanted]))) ?? {};
  const perpReferences: Record<string, PriceReading> = {};
  for (const [market, key] of references) { const r = prices[key]; if (r) perpReferences[market] = r; }
  const pools: PoolLiquidity[] = [];
  const sold = [...new Set(swaps.map((s) => (s.sell.mint === "SOL" ? WRAPPED_SOL_MINT : s.sell.mint)))];
  for (const mint of sold) pools.push(...((await attempt(() => input.market.pools(mint))) ?? []));
  return [...findings, ...checkMarket({
    actions: proposal.actions, prices, perpReferences, pools,
    now, maxAgeMs: input.maxAgeMs, ...(input.toleranceBps === undefined ? {} : { toleranceBps: input.toleranceBps }),
  })];
}
