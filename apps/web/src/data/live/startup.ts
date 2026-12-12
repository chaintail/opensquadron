import { projectionRequest } from "./projection.ts";
import type {
  Address, Exact, PerpPosition, ProposalView, Rpc, RpcCompiledInstruction, RpcTransaction, Sig,
  SquadronSnapshot, ValuedBalance, VenueId,
} from "@opensquadron/contracts";
import { KEYLESS_ASSETS } from "@opensquadron/market/keyless";
import {
  add, calculateExposure, calculateLiquidReserves, calculateNav, calculateStress, compare, divide,
  multiply, sum, toRaw,
} from "@opensquadron/risk";
import { checkProposal } from "@opensquadron/intel";
import { SolanaRpc } from "@opensquadron/solana";
import { SQUADS_PROGRAM_ID } from "@opensquadron/squads";
import type { createVenueRegistry } from "@opensquadron/venues";
import type { DataProvider } from "../api/index.ts";
import { LiveDataError } from "./errors.ts";
import type { PortfolioInput, TreasuryProjection } from "./portfolio.ts";
import { createLiveProvider, listingEndpointsFor, orderEndpointsForDiscovery } from "./provider.ts";
import { keySquadrons } from "./discovery.ts";
import { LIQUID_STABLE_MINTS, VERIFIED_USDC_MINT, VERIFIED_USDT_MINT } from "./tokens.ts";

const ROUNDING = { places: 8, rounding: "halfEven" } as const;
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MAX_HISTORY_SIGNATURES = 25;
const MAX_INSPECTED_TRANSACTIONS = 10;

// Anchor instruction discriminators for Squads v4 execute instructions (`@sqds/multisig`).
const EXECUTE_DISCRIMINATORS: Readonly<Record<ProposalView["kind"], readonly number[]>> = {
  vault: [194, 8, 161, 87, 153, 164, 25, 171],
  config: [114, 146, 244, 189, 252, 140, 36, 40],
  batch: [172, 44, 179, 152, 21, 127, 234, 180],
};

const DEFAULT_STRESS_SCENARIOS = [
  { scenario: "SOL falls 30%", moves: { SOL: "-30" } },
  { scenario: "SOL falls 10%", moves: { SOL: "-10" } },
  { scenario: "SOL rises 10%", moves: { SOL: "10" } },
  { scenario: "SOL rises 30%", moves: { SOL: "30" } },
] as const;

function decodeBase58(text: string): Uint8Array | null {
  if (typeof text !== "string" || text.length === 0) return null;
  let value = 0n;
  for (const ch of text) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const out: number[] = [];
  while (value > 0n) {
    out.push(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    out.push(0);
  }
  out.reverse();
  return Uint8Array.from(out);
}

function clampNonNegative(value: Exact): Exact {
  return compare(value, "0") < 0 ? "0" : value;
}

/**
 * Projects verified venue positions into per-(venue, vault) equity balances, counted once per
 * venue account so shared portfolio capital (e.g. multi-leg Percolator portfolios) is never
 * double-counted. Returns `[]` when no positions are open.
 */
export function liveVenueBalances(
  snapshot: SquadronSnapshot,
  positions: readonly PerpPosition[],
  now: number,
  endpoint: string,
): ValuedBalance[] {
  if (positions.length === 0) return [];
  const vaultByAddress = new Map<Address, number>(snapshot.vaults.map(v => [v.address, v.index]));
  // Group by (venue, vaultIndex, account) so shared-capital portfolios count once per account.
  const byAccount = new Map<string, { venue: VenueId; vaultIndex: number; owner: Address; legs: PerpPosition[] }>();
  for (const pos of positions) {
    const vaultIndex = vaultByAddress.get(pos.owner);
    if (vaultIndex === undefined) {
      throw new LiveDataError("INVALID_DATA", `Position owner is not a vault of squadron: ${pos.owner}`);
    }
    const accountKey = `${pos.venue}:${vaultIndex}:${pos.account}`;
    const entry = byAccount.get(accountKey) ?? { venue: pos.venue, vaultIndex, owner: pos.owner, legs: [] };
    entry.legs.push(pos);
    byAccount.set(accountKey, entry);
  }
  const byVenueVault = new Map<string, { venue: VenueId; vaultIndex: number; owner: Address; equities: Exact[] }>();
  for (const group of byAccount.values()) {
    let accountEquity: Exact;
    if (group.legs.length === 1) {
      const leg = group.legs[0]!;
      accountEquity = clampNonNegative(add(leg.collateralUsd, leg.unrealizedPnlUsd));
    } else {
      // Multi-leg shared portfolio (e.g. Percolator): each leg reports leverage = notional / accountEquity.
      const withLev = group.legs.find(l => compare(l.leverage, "0") > 0 && compare(l.notionalUsd, "0") > 0);
      accountEquity = withLev
        ? clampNonNegative(divide(withLev.notionalUsd, withLev.leverage, { places: 6, rounding: "halfEven" }))
        : clampNonNegative(add(group.legs[0]!.collateralUsd, sum(group.legs.map(l => l.unrealizedPnlUsd))));
    }
    const key = `${group.venue}:${group.vaultIndex}`;
    const bucket = byVenueVault.get(key) ?? { venue: group.venue, vaultIndex: group.vaultIndex, owner: group.owner, equities: [] };
    bucket.equities.push(accountEquity);
    byVenueVault.set(key, bucket);
  }
  const out: ValuedBalance[] = [];
  for (const bucket of byVenueVault.values()) {
    const equityUsd = clampNonNegative(sum(bucket.equities));
    out.push({
      holder: bucket.venue,
      vaultIndex: bucket.vaultIndex,
      owner: bucket.owner,
      asset: { mint: VERIFIED_USDC_MINT, symbol: "USDC", decimals: 6 },
      amount: toRaw(equityUsd, 6, "halfEven"),
      price: { value: "1", source: bucket.venue, observedAt: now, stale: false, endpoint },
      valueUsd: equityUsd,
    });
  }
  return out;
}

/** Exact treasury projection for live risk and overview once venue positions are open. */
export function liveTreasuryProjection(input: PortfolioInput): TreasuryProjection {
  const navUsd = calculateNav(input.balances);
  const liquidReservesUsd = calculateLiquidReserves(input.balances, LIQUID_STABLE_MINTS);
  const marginUsePct = compare(navUsd, "0") > 0
    ? divide(multiply(sum(input.positions.map(p => p.collateralUsd)), "100"), navUsd, ROUNDING)
    : "0";
  const betaMap: Record<string, { asset: string; beta: Exact }> = Object.fromEntries(
    KEYLESS_ASSETS.map(a => [a.mint, { asset: a.symbol, beta: "1" }]),
  );
  betaMap.SOL = { asset: "SOL", beta: "1" };
  betaMap[VERIFIED_USDT_MINT] = { asset: "USDT", beta: "1" };
  const exposure = compare(navUsd, "0") > 0 ? calculateExposure(input.balances, input.positions, betaMap, ROUNDING) : [];
  const stress = compare(navUsd, "0") > 0
    ? calculateStress(navUsd, exposure, DEFAULT_STRESS_SCENARIOS, ROUNDING)
    : [];
  return { liquidReservesUsd, marginUsePct, stress };
}

function isMatchingExecuteTransaction(tx: RpcTransaction, proposal: ProposalView, signature: Sig): boolean {
  if (!tx.meta || tx.meta.err !== null) return false;
  if (tx.transaction.signatures[0] !== signature) return false;
  const keys = [
    ...tx.transaction.message.accountKeys,
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  const allIxs: RpcCompiledInstruction[] = [
    ...tx.transaction.message.instructions,
    ...(tx.meta.innerInstructions ?? []).flatMap(group => group.instructions),
  ];
  const expectedDisc = EXECUTE_DISCRIMINATORS[proposal.kind];
  for (const ix of allIxs) {
    if (keys[ix.programIdIndex] !== SQUADS_PROGRAM_ID) continue;
    const raw = decodeBase58(ix.data);
    if (!raw || raw.length < 8 || !expectedDisc.every((b, i) => raw[i] === b)) continue;
    const ixKeys = new Set(ix.accounts.map(index => keys[index]));
    if (
      ixKeys.has(proposal.multisig)
      && ixKeys.has(proposal.pdas.proposal)
      && ixKeys.has(proposal.pdas.transaction)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Finds the Squads execute transaction signature for an executed proposal using two-endpoint
 * verified history reads (`getSignaturesForAddressVerified` + `getTransactionVerified`).
 * Fails closed on endpoint disagreement and never falls back to a single endpoint.
 */
export async function findExecutionSignature(rpc: Rpc, proposal: ProposalView): Promise<Sig | null> {
  if (proposal.status !== "executed") return null;
  if (!rpc.getSignaturesForAddressVerified || !rpc.getTransactionVerified) return null;
  const sigRes = await rpc.getSignaturesForAddressVerified(proposal.pdas.proposal, {
    commitment: "confirmed",
    limit: MAX_HISTORY_SIGNATURES,
  });
  if (!sigRes.read.match) {
    throw new LiveDataError("ENDPOINT_MISMATCH", "Stop: independent RPC endpoints disagreed on proposal history");
  }
  const candidates = sigRes.signatures.filter(entry => entry.err === null).slice(0, MAX_INSPECTED_TRANSACTIONS);
  for (const entry of candidates) {
    const txRes = await rpc.getTransactionVerified(entry.signature, { commitment: "confirmed" });
    if (!txRes.read.match) {
      throw new LiveDataError("ENDPOINT_MISMATCH", "Stop: independent RPC endpoints disagreed on execute transaction");
    }
    if (txRes.transaction && isMatchingExecuteTransaction(txRes.transaction, proposal, entry.signature)) {
      return entry.signature;
    }
  }
  return null;
}

export type StartupPair =
  | { ok: true; pair: readonly [string, string] }
  | { ok: false; problem: "secondMissing" | "sameHost" | "invalid" };

export interface StartupProviderConfig {
  pair: StartupPair;
  serverUrl: string;
  watching: string | null;
  /** The connected wallet's key, or a function returning it when a list is read: its squadrons are found by member key. */
  member?: string | null | (() => string | null);
  /** Parsed proof/gates/d1.json (discovery order and limits), when the build carries it. */
  discoveryGate?: unknown;
  venues: ReturnType<typeof createVenueRegistry>;
  fetch?: typeof fetch;
}

/**
 * Builds the live `DataProvider` from validated startup settings, keeping indexed listings off
 * endpoints that refuse them while wiring verified `venueBalances`, `treasury` and `executionSignature`.
 */
export function createConfiguredLiveProvider(config: StartupProviderConfig): DataProvider {
  const { pair, serverUrl, watching, venues } = config;
  if (!pair.ok) return {
    async read() {
      throw new Error(pair.problem === "secondMissing"
        ? "Set a second independent RPC endpoint in Connection settings."
        : pair.problem === "sameHost"
          ? "The two RPC endpoints must come from two different providers."
          : "Check the RPC endpoints in Connection settings. Use HTTPS URLs.");
    },
  };
  const rpcEndpoints = orderEndpointsForDiscovery(pair.pair);
  const listingEndpoints = listingEndpointsFor(rpcEndpoints);
  const baseFetch = config.fetch;
  // Discovery's indexed queries go only to an endpoint that answers them; the squadrons it finds are
  // then read from both endpoints by the listing.
  const squadrons = keySquadrons({
    member: typeof config.member === "function" ? config.member : () => (config.member as string | null | undefined) ?? null,
    watching,
    ...(config.discoveryGate === undefined ? {} : { gate: config.discoveryGate }),
    listingRpc: signal => new SolanaRpc(listingEndpoints, {
      projectionReads: true,
      batchSize: 1,
      signal,
      fetch: (url, init) => (baseFetch ?? globalThis.fetch)(url, projectionRequest(url, init, serverUrl, signal)),
    }),
  });
  const provider: DataProvider = createLiveProvider({
    rpcEndpoints,
    ...(serverUrl ? { serverUrl } : {}),
    ...(config.fetch ? { fetch: config.fetch } : {}),
    squadrons,
    venues,
    async venueBalances(snapshot, context, verified) {
      if (verified) return liveVenueBalances(snapshot, verified.positions, verified.now, verified.rpc.endpoint);
      const positions = await provider.read("usePositions", { multisig: snapshot.multisig }, context);
      return liveVenueBalances(snapshot, positions, Date.now(), rpcEndpoints[0]);
    },
    async treasury(input) {
      return liveTreasuryProjection(input);
    },
    async executionSignature(proposal, _context, verified) {
      if (!verified) return null;
      return findExecutionSignature(verified.rpc, proposal);
    },
    async intel(proposal, context) {
      const snapshot = await provider.read("useSquadron", { multisig: proposal.multisig }, context);
      // Missing history, valuation and simulation evidence stays visible as review/stop findings.
      return checkProposal({ proposal, snapshot, sources: [], now: Date.now(), maxAgeMs: 60_000, scope: "innerAsVault" });
    },
  });
  return provider;
}
