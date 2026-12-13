import type {
  Address, DecodedAction, Finding, PoolLiquidity, ProposalView, ReadOptions,
  Reading, Rpc, SimulationCheck, SquadronSnapshot, UnixMs, ValuedBalance, VerifiedRead,
} from "@opensquadron/contracts";
import { checkMarket, checkProposal, extractTokenMints, inspectProposalTokens, parseCoinGeckoTokenGate } from "@opensquadron/intel";
import type { CmcTokenClient, CoinGeckoTokenSource, PriceReading } from "@opensquadron/intel";
import { keylessAsset, WRAPPED_SOL_MINT } from "@opensquadron/market";
import { computeTreasuryShare, DEFAULT_MAX_AGE_MS } from "@opensquadron/agent";
import type { AuditTreasury } from "@opensquadron/agent";

/** Market data the checks read. A provider failure is an absent answer; the checks turn it into Review. */
export interface IntelMarket {
  prices(mints: (Address | "SOL")[]): Promise<Record<string, PriceReading>>;
  pools(mint: Address): Promise<PoolLiquidity[]>;
}

/** Chain and provider clients used for token security and holder-concentration inspection. */
export interface IntelTokenClients {
  /** Product RPC client supporting two-endpoint byte-compared `readVerified`. */
  rpc: Pick<Rpc, "readVerified">;
  /** CoinGecko paid-tier adapter (`onchainTokenInfo`, `pools`, `poolDetail`), or a lazy resolver when plan is auto-detected. */
  coingecko?: CoinGeckoTokenSource | (() => Promise<CoinGeckoTokenSource | undefined>);
  /** Parsed `proof/gates/m2.json`. Required to enable any CoinGecko token endpoint. */
  coingeckoGate?: unknown;
  /** Gate-driven CoinMarketCap token client (`createCmcTokenClient`). */
  cmc?: CmcTokenClient;
  /** Optional read options forwarded to `rpc.readVerified`. */
  readOptions?: ReadOptions;
  /** When true, also inspect CoinGecko pool detail if G-M2 proved it. */
  includePoolDetail?: boolean;
}

export interface IntelInputs {
  snapshot: SquadronSnapshot;
  proposal: ProposalView;
  /** Decoded proposals of the squadron's recent window. `stale` is set when any of them could not be read. */
  history: Reading<ProposalView[]>;
  /** Compatibility input for callers that know the treasury holds only vault assets. */
  balances?: readonly ValuedBalance[];
  treasury?: AuditTreasury;
  clock?: () => UnixMs;
  market: IntelMarket;
  /** Two-endpoint RPC and gated market clients for `inspectProposalTokens`. */
  tokens?: IntelTokenClients;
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

/** Legacy vault-only inputs and complete account reads use the same exact calculation. */
export const treasuryShare = computeTreasuryShare;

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

const unavailableRpc: Pick<Rpc, "readVerified"> = {
  async readVerified() {
    throw new Error("RPC client unavailable");
  },
};

function unavailableCoinGecko(gate: unknown): CoinGeckoTokenSource {
  let plan: "pro" | "demo" = "pro";
  try {
    plan = parseCoinGeckoTokenGate(gate, "pro").keyAccepted ? "pro" : "demo";
  } catch {
    plan = "pro";
  }
  const fail = async (): Promise<never> => { throw new Error("CoinGecko unavailable"); };
  return { plan, onchainTokenInfo: fail, pools: fail, poolDetail: fail };
}

async function resolveCoinGecko(tokens: IntelTokenClients | undefined): Promise<CoinGeckoTokenSource | undefined> {
  if (!tokens?.coingecko) return undefined;
  if (typeof tokens.coingecko !== "function") return tokens.coingecko;
  try {
    return await tokens.coingecko();
  } catch {
    // A configured CoinGecko client whose plan check failed must surface as unavailable (Review), never Pass.
    return unavailableCoinGecko(tokens.coingeckoGate);
  }
}

/** Every finding for one proposal: transaction checks, market checks for swaps/perps, and token security checks. */
export async function proposalFindings(input: IntelInputs): Promise<Finding[]> {
  const { proposal, snapshot, now } = input;
  const clock = input.clock ?? (() => now);
  const read = publicRead(proposal.read);
  const view: ProposalView = { ...proposal, read };
  const obsolete = proposal.kind === "config" && proposal.stale &&
    (proposal.status === "approved" || proposal.status === "active" || proposal.status === "draft");
  const sources: Reading<string>[] = [
    { value: `proposal ${proposal.index} is ${proposal.status}${obsolete ? " but can no longer execute" : ""}`,
      source: "chain", observedAt: now, slot: snapshot.slot, stale: false, endpoint: read.endpoints[0] },
    { value: `squadron snapshot at slot ${snapshot.slot}`, source: "chain", observedAt: now, slot: snapshot.slot, stale: false, endpoint: read.endpoints[0] },
  ];
  const swaps = proposal.actions.filter((a): a is Extract<DecodedAction, { kind: "swap" }> => a.kind === "swap");
  const perps = proposal.actions.filter((a): a is Extract<DecodedAction, { kind: "perp.open" | "perp.close" }> => a.kind === "perp.open" || a.kind === "perp.close");

  let marketCheck: Omit<Parameters<typeof checkMarket>[0], "now"> | undefined;
  if (swaps.length > 0 || perps.length > 0) {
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
    marketCheck = {
      actions: proposal.actions, prices, perpReferences, pools,
      maxAgeMs: input.maxAgeMs, ...(input.toleranceBps === undefined ? {} : { toleranceBps: input.toleranceBps }),
    };
  }

  let tokenFindings: Finding[] = [];
  if (extractTokenMints(proposal.actions).length > 0) {
    const coingecko = await resolveCoinGecko(input.tokens);
    tokenFindings = await inspectProposalTokens(proposal.actions, {
      rpc: input.tokens?.rpc ?? unavailableRpc,
      readOptions: { minContextSlot: snapshot.slot, ...input.tokens?.readOptions },
      ...(coingecko ? { coingecko } : {}),
      ...(input.tokens?.coingeckoGate === undefined ? {} : { coingeckoGate: input.tokens.coingeckoGate }),
      ...(input.tokens?.cmc ? { cmc: input.tokens.cmc } : {}),
      ...(input.tokens?.includePoolDetail === undefined ? {} : { includePoolDetail: input.tokens.includePoolDetail }),
      now: clock,
      maxAgeMs: input.maxAgeMs,
    });
  }

  // Provider reads can outlast evidence obtained at the start of the request.
  const finished = clock();
  const share = treasuryShare(proposal.actions, input.treasury?.balances ?? input.balances, snapshot, finished,
    input.treasury, Math.min(input.maxAgeMs, DEFAULT_MAX_AGE_MS));
  const findings = checkProposal({
    proposal: view, snapshot, history: input.history, ...(share ? { treasurySharePct: share } : {}),
    sources, now: finished, maxAgeMs: input.maxAgeMs, scope: input.scope,
  });
  const marketFindings = marketCheck ? checkMarket({ ...marketCheck, now: finished }) : [];
  return [...findings, ...marketFindings, ...tokenFindings];
}
