// Initialize the browser globals before any module that imports Squads decoders.
import "./runtime.ts";
import { EXACT_HISTORY_LIMIT, isPending, readArchiveRange, readHistory, type ProposalIndex } from "./proposalHistory.ts";
import { readBatchReview } from "./batchReview.ts";
import { readVaults } from "./vaultReads.ts";
import { projectionRequest } from "./projection.ts";
import { rosterRpc, type MemberCandidates } from "./discovery.ts";
import {
  AddressSchema, ExactSchema, FindingSchema, PerpMarketSchema, PerpPositionSchema, RiskReportSchema,
  SettlementSchema, SettlementV14Schema, U64Schema, ValuedBalanceSchema,
} from "@opensquadron/contracts";
import type {
  Address, DataHookName, DataHookParams, DataHookResult, Finding, Ix, PerpPosition, ProposalView, Rpc,
  SettlementBaseline, SettlementV14, Sig, SquadronSnapshot, U64, ValuedBalance,
} from "@opensquadron/contracts";
import type { AddressLookupTableAccount } from "@solana/web3.js";
import { SolanaRpc } from "@opensquadron/solana";
import { healthFindings, loadProposalContext, loadSquadron } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
import { phoenixIdleBalance } from "@opensquadron/venue-phoenix";
import type { IdleVenueEquity } from "@opensquadron/risk";
import { idleBalances } from "./idle.ts";
import { decodeConfigTransaction, decompileStoredMessage, parseStoredMessage } from "@opensquadron/decode";
import type { DataProvider, DataReadContext, DataReaders } from "../api/provider.ts";
import { abortable, LiveDataError, readGroupAccount, unavailable } from "./errors.ts";
import { bytes, verifiedAddressLimit, verifiedRpc } from "./verified.ts";
import { vaultBalances } from "./balances.ts";
import type { LiveRpc } from "./balances.ts";
import { liveMarket } from "./market.ts";
import type { LiveMarketOptions } from "./market.ts";
import { outdated } from "../market/prices.ts";
import { portfolio, valuedInput } from "./portfolio.ts";
import type { PortfolioInput, TreasuryProjection } from "./portfolio.ts";
import { tokenMetadata } from "./metadata.ts";
import { decodeWithVenues } from "./venueDecode.ts";

export interface PositionTime {
  observedAt: number;
  sourceAt?: number;
}

export interface LiveProviderOptions extends LiveMarketOptions {
  /** Inject an RPC client, or supply two independent hosts to construct one per request. */
  rpc?: LiveRpc;
  /** For injected transports, an independent index to corroborate archives above the scan limit. */
  proposalIndexPeer?: ProposalIndex;
  rpcEndpoints?: [string, string];
  venues: ReturnType<typeof createVenueRegistry>;
  /** Imported addresses or a supplier of membership candidates. */
  squadrons: readonly Address[] | ((context: DataReadContext) => Promise<Address[] | MemberCandidates>);
  vaultIndexes?: number[];
  /** Browser-local discovery hints. Addresses are always derived from the chain-read multisig. */
  vaultIndexesBySquadron?: (multisig: Address) => readonly number[];
  agentKeys?: Address[];
  now?: () => number;
  maxProposalPages?: number;
  /** Complete account equity, counted once per venue account, including flat portfolios. */
  venueBalances?: (
    snapshot: SquadronSnapshot,
    context: DataReadContext,
    verified?: { rpc: Rpc; positions: readonly PerpPosition[]; now: number; times: ReadonlyMap<Address, PositionTime> },
  ) => Promise<ValuedBalance[]>;
  treasury?: (input: PortfolioInput, context: DataReadContext) => Promise<TreasuryProjection>;
  intel?: (proposal: ProposalView, context: DataReadContext) => Promise<Finding[]>;
  executionSignature?: (
    proposal: ProposalView,
    context: DataReadContext,
    verified?: { rpc: Rpc },
  ) => Promise<Sig | null>;
  /** Optional pre-execute baseline for fast keeper settlement checks. */
  settlementBaseline?: (proposal: ProposalView, context: DataReadContext) => Promise<SettlementBaseline | undefined>;
  /** Number of immediate re-checks when settlement is unobserved or retryable. Defaults to 1. */
  settlementRechecks?: number;
  /** Delay in milliseconds before each settlement re-check. Defaults to 1000. */
  settlementRecheckDelayMs?: number;
}

const DEFAULT_SETTLEMENT_RECHECKS = 1;
const DEFAULT_SETTLEMENT_RECHECK_DELAY_MS = 1_000;
const DEFAULT_PENDING_WINDOW_MS = 45_000;
const MIN_RECHECK_WINDOW_MS = 15_000;

/**
 * Public endpoints measured to refuse indexed listing queries (`getProgramAccounts` and
 * `getTokenAccountsByOwner`, HTTP 403 `-32602`) without a personal token. Listings never go to
 * these hosts; every listed account is still verified by a direct read on BOTH endpoints.
 */
export const NO_INDEXED_RPC_HOSTS: ReadonlySet<string> = new Set([
  "solana-rpc.publicnode.com",
  "solana-devnet-rpc.publicnode.com",
  "solana-testnet-rpc.publicnode.com",
]);

function isNoIndexedEndpoint(endpoint: string): boolean {
  try {
    return NO_INDEXED_RPC_HOSTS.has(new URL(endpoint).hostname.toLowerCase().replace(/\.$/, ""));
  } catch {
    return false;
  }
}

/** Endpoints that support indexed queries (`getProgramAccounts`, `getTokenAccountsByOwner`). */
export function listingEndpointsFor(endpoints: readonly [string, string]): string[] {
  const supported = endpoints.filter(ep => !isNoIndexedEndpoint(ep));
  return supported.length > 0 ? supported : [...endpoints];
}

/** Puts indexed-capable endpoints first while keeping both independent legs for verification. */
export function orderEndpointsForDiscovery(endpoints: readonly [string, string]): [string, string] {
  return isNoIndexedEndpoint(endpoints[0]) && !isNoIndexedEndpoint(endpoints[1])
    ? [endpoints[1], endpoints[0]]
    : [endpoints[0], endpoints[1]];
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableSettlement(value: SettlementV14): boolean {
  return value.state === "notObserved" || (value.state === "failed" && value.retryable);
}

function pendingRequestAddress(p: ProposalView, multisig: Address, observed: SettlementV14): Address {
  if (observed.state === "notObserved") return observed.request;
  const withAccount = p.actions.find(
    (a): a is Extract<typeof a, { account: Address }> => "account" in a && typeof a.account === "string",
  );
  return withAccount?.account ?? multisig;
}

/** Browser projections. Every signing operation must make its own fresh, device-side verified read. */
export function createLiveProvider(options: LiveProviderOptions): DataProvider {
  if (!options.rpc && !options.rpcEndpoints) throw new Error("Two RPC endpoints or an RPC client are required");
  if (options.rpcEndpoints && new URL(options.rpcEndpoints[0]).hostname === new URL(options.rpcEndpoints[1]).hostname) {
    throw new Error("Verification requires independent RPC hosts");
  }
  const maxPages = options.maxProposalPages;
  if (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1)) throw new RangeError("Invalid proposal page bound");
  const settlementRechecks = options.settlementRechecks ?? DEFAULT_SETTLEMENT_RECHECKS;
  if (!Number.isSafeInteger(settlementRechecks) || settlementRechecks < 0) throw new RangeError("Invalid settlement re-check bound");
  const settlementRecheckDelayMs = options.settlementRecheckDelayMs ?? DEFAULT_SETTLEMENT_RECHECK_DELAY_MS;
  if (!Number.isSafeInteger(settlementRecheckDelayMs) || settlementRecheckDelayMs < 0) throw new RangeError("Invalid settlement re-check delay");
  // Snapshot startup configuration; neither caller mutation nor query cache supplies chain evidence.
  const imported = typeof options.squadrons === "function" ? options.squadrons : [...options.squadrons];
  const vaultIndexes = options.vaultIndexes ? [...options.vaultIndexes] : undefined;
  const agentKeys = options.agentKeys ? [...options.agentKeys] : undefined;

  function readers(context: DataReadContext, name: DataHookName): DataReaders {
    const range = context.archiveRange;
    if (range !== undefined && (name !== "useProposals" || !range || typeof range.report !== "function" ||
        Object.keys(context).some(key => key !== "signal" && key !== "archiveRange") ||
        Object.keys(range).some(key => !["from", "to", "highest", "report"].includes(key)))) {
      throw new LiveDataError("INVALID_DATA", "A proposal range must be checked on its own");
    }
    if (context.activityGroup !== undefined && (context.activityGroup !== true || name !== "useSquadron" ||
        Object.keys(context).some(key => key !== "signal" && key !== "activityGroup"))) {
      throw new LiveDataError("INVALID_DATA", "An Activity group check must run on its own");
    }
    // Explicit checks require new observations on both legs, including the same-origin relay.
    // Keep sharing for ordinary summaries and list browsing.
    const projectionReads = !range && !context.activityGroup && !context.decisionsOnly &&
      name !== "useProposal" && name !== "useIntel" && name !== "useSettlement";
    const { signal } = context;
    const customFetch = options.fetch;
    const transport: typeof fetch = customFetch && customFetch !== globalThis.fetch
      ? (url, init) => customFetch(url, init)
      : (url, init) => globalThis.fetch(url, init);
    const requestFetch: typeof fetch = (url, init) =>
      transport(url, projectionRequest(url, init, projectionReads ? options.serverUrl : undefined, signal));
    const ordered = options.rpcEndpoints ? orderEndpointsForDiscovery(options.rpcEndpoints) : undefined;
    // Projection queries may coalesce. Signing flows always construct their own uncached clients.
    const discovery = options.rpc ?? new SolanaRpc(ordered!, { batchSize: 1, fetch: requestFetch, signal, projectionReads });
    const listing: LiveRpc = options.rpc ?? new SolanaRpc(listingEndpointsFor(ordered!), { batchSize: 1, fetch: requestFetch, signal, projectionReads });
    const verified = verifiedRpc(discovery, signal, listing);
    // A cached address may now belong to a group that removed this member.
    // Bypass both the projection transport and the relay cache for the pair.
    const rpc = name === "useSquadrons" && typeof imported === "function" && !options.rpc
      ? rosterRpc(verified, verifiedRpc(new SolanaRpc(ordered!, {
        batchSize: 1, signal,
        fetch: (url, init) => transport(url, projectionRequest(url, init, undefined, signal)),
      }), signal))
      : verified;
    const maxKeys = verifiedAddressLimit(discovery);
    // SQ-01 treats its GPA rows as discovery only and verifies the selected page itself.
    const proposalRpc = { ...rpc, getProgramAccounts: (...args: Parameters<LiveRpc["getProgramAccounts"]>) => {
      signal.throwIfAborted();
      return listing.getProgramAccounts(...args);
    } };
    const listingPair = options.rpc
      ? (options.proposalIndexPeer ? () => [options.rpc!, options.proposalIndexPeer!] as const : undefined)
      : ordered!.some(isNoIndexedEndpoint) ? undefined : () => {
          const client = (endpoint: string) => new SolanaRpc([endpoint], { batchSize: 1, fetch: requestFetch, signal, projectionReads });
          return [client(ordered![0]), client(ordered![1])] as const;
        };
    const clock = options.now ?? Date.now;
    const now = clock();
    const market = liveMarket({ ...options, keyless: { ...options.keyless, accounts: options.keyless?.accounts ?? {
      async read(addresses) {
        const accounts = await rpc.getAccounts([...addresses]);
        return { accounts: accounts.map(a => a ? bytes(a.dataB64) : null), slot: Math.max(0, ...accounts.map(a => a?.slot ?? 0)), endpoint: rpc.endpoint };
      },
    } } }, signal);
    const memo = new Map<string, Promise<unknown>>();
    function once<T>(key: string, read: () => Promise<T>): Promise<T> {
      let result = memo.get(key);
      if (!result) { result = read(); memo.set(key, result); }
      return result as Promise<T>;
    }
    function snapshot(multisig: Address) {
      AddressSchema.parse(multisig);
      return once(`snapshot:${multisig}`, () => {
        const extra = options.vaultIndexesBySquadron?.(multisig) ?? [];
        if (extra.some(index => !Number.isInteger(index) || index < 0 || index > 255)) {
          throw new LiveDataError("INVALID_DATA", "Invalid vault index");
        }
        // Query owns the one retry for the initial display read. Keep the
        // same pair, slot reconciliation and receipt checks. Spending-limit
        // discovery and verification still use the normal RPC below.
        let group = rpc;
        if (name === "useSquadron" && projectionReads && !options.rpc) {
          const first = verifiedRpc(new SolanaRpc(ordered!, {
            batchSize: 1, fetch: requestFetch, signal, projectionReads, retries: 0,
          }), signal);
          group = {
            ...rpc,
            getAccount: (address, opts) => readGroupAccount(first.getAccount(address, opts), signal),
          };
        }
        return loadSquadron(group, multisig, { vaultIndexes: [...new Set([...(vaultIndexes ?? []), ...extra])], agentKeys });
      });
    }
    async function decode(proposal: ProposalView): Promise<ProposalView> {
      if (proposal.kind === "config") {
        // Verify status, staleness and the transaction together. Only a change
        // that can still take effect should be projected against today's settings.
        const squadron = await snapshot(proposal.multisig);
        const { transaction, read } = await loadProposalContext(rpc, proposal, {
          minContextSlot: squadron.slot, expectedTransactionIndex: squadron.transactionIndex, signal,
        });
        const decoded = decodeConfigTransaction(transaction, squadron, { proposal });
        if (decoded.index !== proposal.index) throw new LiveDataError("INVALID_DATA", "Config transaction index mismatch");
        return { ...proposal, read, actions: decoded.actions, flags: [...proposal.flags, ...decoded.flags] };
      }
      if (!proposal.innerMessageB64) {
        // Batch members retain their own boundaries, evidence and risk flags in the detail page.
        // The parent has no single instruction message. Never flatten it into a signable transfer.
        if (proposal.kind === "batch") {
          if (context.batchReview) {
            const page = await readBatchReview(proposal, context.batchReview.first, rpc, signal, decodeMessage);
            context.batchReview.report(page);
          }
          return proposal;
        }
        return { ...proposal, flags: [...proposal.flags, { code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory",
          evidence: { kind: proposal.kind, reason: "Transaction actions have not been decoded" } }] };
      }
      const slot = Math.max(0, ...proposal.read.accounts.map(a => a.slot));
      const message = parseStoredMessage(bytes(proposal.innerMessageB64), "compact");
      const { lookupTables, read } = message.addressTableLookups.length
        ? await loadProposalContext(rpc, proposal, { minContextSlot: slot, signal })
        : { lookupTables: [], read: proposal.read };
      const floor = Math.max(slot, ...read.accounts.map(row => row.slot));
      const decoded = await decodeInstructions(decompileStoredMessage(message, { lookupTables }), floor);
      return { ...proposal, read, actions: decoded.actions, flags: [...proposal.flags, ...decoded.flags] };
    }
    async function decodeMessage(encoded: string, minContextSlot: number, lookupTables: AddressLookupTableAccount[]) {
      const message = parseStoredMessage(bytes(encoded), "compact");
      return decodeInstructions(decompileStoredMessage(message, { lookupTables }), minContextSlot);
    }
    async function decodeInstructions(instructions: Ix[], minContextSlot: number) {
      const metadata = await once(`metadata:${minContextSlot}:${JSON.stringify(instructions.map(ix => [ix.programId, ...ix.keys.map(k => k.pubkey)]))}`,
        () => tokenMetadata(rpc, instructions, minContextSlot));
      const actions: ProposalView["actions"] = [];
      const flags: ProposalView["flags"] = [];
      const venues = options.venues.list().map(venue => (ix: Ix) => venue.decode(ix));
      for (const ix of instructions) {
        const result = decodeWithVenues(ix, venues, metadata);
        actions.push(...result.actions); flags.push(...result.flags);
      }
      return { actions, flags };
    }
    function decisions(multisig: Address) {
      return once("decisions:" + multisig, () => readHistory({ multisig, rpc: proposalRpc, maxKeys, context, maxPages, listingPair }, "decisions"));
    }
    // A limited display count is never a signing, health or export decision.
    async function pendingSummary(multisig: Address) {
      if (!listingPair && BigInt((await snapshot(multisig)).transactionIndex) > EXACT_HISTORY_LIMIT) {
        const rows = await readHistory({ multisig, rpc: proposalRpc, maxKeys, context }, "recent");
        return { rows, pendingScope: "recent" as const };
      }
      return { rows: await decisions(multisig), pendingScope: undefined };
    }
    async function decodeRows(rows: ProposalView[]) {
      const result: ProposalView[] = [];
      for (const value of rows) {
        signal.throwIfAborted();
        result.push(await decode(value));
      }
      return result;
    }
    async function proposals(multisig: Address): Promise<ProposalView[]> {
      if (range) {
        AddressSchema.parse(multisig);
        const { report } = range;
        const { rows, proof } = await readArchiveRange({ multisig, rpc, maxKeys, context, maxPages }, range);
        const result = await decodeRows(rows);
        signal.throwIfAborted();
        report(proof);
        signal.throwIfAborted();
        return result;
      }
      return once("proposals:" + multisig, async () => {
        const rows = context.decisionsOnly ? await decisions(multisig)
          : await readHistory({ multisig, rpc: proposalRpc, maxKeys, context, maxPages, listingPair }, context.history ? "browse" : "complete");
        return decodeRows(rows);
      });
    }
    async function proposal(multisig: Address, index: U64) {
      AddressSchema.parse(multisig); U64Schema.parse(index);
      const values = await readHistory({ multisig, rpc: proposalRpc, maxKeys, context }, { index });
      if (values[0]?.index !== index) throw new LiveDataError("NOT_FOUND", "Proposal not found");
      return decode(values[0]);
    }
    function positionRead(multisig: Address) {
      return once(`positions:${multisig}`, async () => {
        const s = await snapshot(multisig);
        const times = new Map<Address, PositionTime>();
        const idleEquity: IdleVenueEquity[] = [];
        const rows = (await readVaults(s.vaults, vault => Promise.all(options.venues.list().map(async venue => {
          const c = { rpc, now: clock() };
          const read = venue.positionsWithEvidence
            ? await venue.positionsWithEvidence(c, vault.address)
            : { positions: await venue.positions(c, vault.address), observedAt: c.now, sourceAt: undefined };
          const positions = PerpPositionSchema.array().parse(read.positions);
          const { observedAt, sourceAt } = read;
          if (outdated({ source: venue.id, observedAt, sourceAt, stale: false }, clock())) unavailable("The venue read expired. Refresh positions.");
          if (positions.some(p => p.owner !== vault.address || p.venue !== venue.id)) {
            throw new LiveDataError("INVALID_DATA", "Position owner or venue differs");
          }
          if (venue.id === "phoenix") {
            // Only the original paired observation can attest equity with no legs.
            const trader = phoenixIdleBalance(read, vault.address);
            if (trader) idleEquity.push({ ...trader, venue: "phoenix" });
          }
          for (const account of new Set(positions.map(p => p.account))) {
            if (times.has(account)) throw new LiveDataError("INVALID_DATA", "Position account was reported by multiple owners or venues");
            times.set(account, { observedAt, ...(sourceAt === undefined ? {} : { sourceAt }) });
          }
          return positions;
        })), signal)).flat(2);
        const idle = idleBalances(s, rows, idleEquity, clock(), rpc.endpoint);
        return { rows, times, idleEquity, idle };
      });
    }
    function balances(multisig: Address, vaultIndex?: number) {
      return once(`balances:${multisig}:${vaultIndex}`, async () =>
        vaultBalances(await snapshot(multisig), rpc, listing, market, vaultIndex, clock, signal,
          name === "useBalances" ? context.tokenAccounts : undefined));
    }
    async function projection(multisig: Address, monthlySpendUsd?: string) {
      if (monthlySpendUsd !== undefined) ExactSchema.parse(monthlySpendUsd);
      const [s, b, { rows: p, times, idle, idleEquity }, { rows: ps, pendingScope }] = await Promise.all([snapshot(multisig), balances(multisig), positionRead(multisig), pendingSummary(multisig)]);
      if (p.length && !options.venueBalances) unavailable("Complete venue account equity is required for NAV");
      const equity = options.venueBalances ? ValuedBalanceSchema.array().parse(await options.venueBalances(s, context, { rpc, positions: p, now: clock(), times })) : [];
      equity.push(...idle);
      if (equity.some(row => row.holder === "vault" || !s.vaults.some(v => v.index === row.vaultIndex && v.address === row.owner))) throw new LiveDataError("INVALID_DATA", "Invalid venue equity attribution");
      if (p.some(position => !equity.some(row => row.owner === position.owner && row.holder === position.venue))) {
        unavailable("Missing venue equity for an open position.");
      }
      const completed = clock();
      if (completed < now || completed - now > 60_000) unavailable("The treasury read expired. Refresh balances and positions.");
      const input: PortfolioInput = { snapshot: s, balances: [...b, ...equity], positions: p, idleEquity,
        pendingCount: ps.filter(isPending).length, now: completed,
        ...(monthlySpendUsd === undefined ? {} : { monthlySpendUsd }) };
      // The treasury projection values every row it gets: it sees the balances NAV counts.
      const value = portfolio(input, await options.treasury?.(valuedInput(input), context));
      return pendingScope ? { ...value, overview: { ...value.overview, pendingScope } } : value;
    }
    return {
      async useSquadrons() {
        const found = typeof imported === "function" ? await imported(context) : imported;
        const candidates = "addresses" in found ? found : undefined;
        const list = [...new Set("addresses" in found ? found.addresses : found)];
        const readOne = async (multisig: Address) => {
          const s = await snapshot(multisig);
          const owner = candidates?.owner;
          if (owner && !(owner.mode === "watch" && owner.key === multisig) && !s.members.some(m => m.key === owner.key)) {
            context.discovery?.exclude(multisig);
            return null;
          }
          const { rows: ps, pendingScope } = await pendingSummary(multisig);
          const health = healthFindings(s, { proposals: ps }, { now, endpoint: rpc.endpoint });
          return { multisig, threshold: s.threshold, memberCount: s.members.length, pendingCount: ps.filter(isPending).length,
            ...(pendingScope ? { pendingScope } : {}),
            health: health.some(f => f.verdict === "stop") ? "danger" as const : health.some(f => f.verdict === "review") ? "warn" as const : "ok" as const };
        };
        if (!context.unavailableSquadron) {
          const rows = await Promise.all(list.map(readOne));
          candidates?.current();
          return rows.filter(row => row !== null);
        }
        const results = await Promise.allSettled(list.map(readOne));
        signal.throwIfAborted();
        candidates?.current();
        const available = results.flatMap(row => row.status === "fulfilled" && row.value ? [row.value] : []);
        const step = context.discovery?.request.kind;
        if (step !== "next" && step !== "retry" && results[0]?.status === "rejected" &&
          results.every(row => row.status === "rejected")) throw results[0].reason;
        for (const [i, row] of results.entries()) {
          if (row.status === "rejected") context.unavailableSquadron(list[i]!);
        }
        return available;
      },
      useSquadron: ({ multisig }) => snapshot(multisig),
      useBalances: ({ multisig, vaultIndex }) => balances(multisig, vaultIndex),
      useOverview: async ({ multisig, monthlySpendUsd }) => (await projection(multisig, monthlySpendUsd)).overview,
      useRisk: async ({ multisig, monthlySpendUsd }) => RiskReportSchema.parse((await projection(multisig, monthlySpendUsd)).risk),
      useProposals: ({ multisig }) => proposals(multisig),
      useProposal: ({ multisig, index }) => proposal(multisig, index),
      usePositions: async ({ multisig }) => {
        const { rows, idle } = await positionRead(multisig);
        context.idleBalances?.(idle);
        return rows;
      },
      async useSettlement({ multisig, index }) {
        const p = await proposal(multisig, index);
        const venues = [...new Set(p.actions.flatMap(a => "venue" in a ? [a.venue] : []))];
        if (!venues.length || p.status !== "executed") return null;
        if (venues.length !== 1) unavailable("Settlement requires a single venue proposal");
        const venue = options.venues.get(venues[0]!) ?? unavailable("Venue is not registered");
        const signature = await options.executionSignature?.(p, context, { rpc });
        if (!signature) unavailable("An execute signature is required to check settlement");
        const baseline = await options.settlementBaseline?.(p, context);
        const ref = { multisig, transactionIndex: index, actions: p.actions };
        const checkOnce = async (): Promise<SettlementV14> => {
          signal.throwIfAborted();
          const currentNow = (options.now ?? Date.now)();
          const raw = baseline === undefined
            ? await venue.settlement({ rpc, now: currentNow }, ref, signature)
            : await venue.settlement({ rpc, now: currentNow }, ref, signature, { baseline });
          return SettlementV14Schema.parse(raw);
        };
        let observed = await checkOnce();
        for (let attempt = 0; attempt < settlementRechecks && isRetryableSettlement(observed); attempt++) {
          await waitAbortable(settlementRecheckDelayMs, signal);
          observed = await checkOnce();
        }
        if (isRetryableSettlement(observed)) {
          const currentNow = (options.now ?? Date.now)();
          const expiresAt = Math.max(p.statusAt + DEFAULT_PENDING_WINDOW_MS, currentNow + MIN_RECHECK_WINDOW_MS);
          return SettlementSchema.parse({
            state: "pending",
            request: pendingRequestAddress(p, multisig, observed),
            expiresAt,
          });
        }
        return SettlementSchema.parse(observed);
      },
      async useHealth({ multisig }) {
        const [s, ps] = await Promise.all([snapshot(multisig), decisions(multisig)]);
        return healthFindings(s, { proposals: ps }, { now, endpoint: rpc.endpoint });
      },
      async useIntel({ multisig, index }) {
        const p = await proposal(multisig, index);
        if (!options.intel) unavailable("Proposal intelligence is not connected");
        return FindingSchema.array().parse(await options.intel(p, context));
      },
      async useVenueMarkets({ venue }) {
        if (venue) {
          const adapter = options.venues.get(venue) ?? unavailable("Venue is not registered");
          return PerpMarketSchema.array().parse(await adapter.markets({ rpc, now }));
        }
        // Every venue: one venue's failed read leaves the others' markets (its own status read reports
        // it); the read fails only when no venue answers.
        const settled = await Promise.allSettled(options.venues.list().map(v => v.markets({ rpc, now })));
        signal.throwIfAborted();
        const answered = settled.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
        if (settled.length && !answered.length) throw (settled[0] as PromiseRejectedResult).reason;
        return PerpMarketSchema.array().parse(answered.flat());
      },
      useVenueStatus: ({ venue, vault }) => options.venues.status({ rpc, now }, venue, vault),
      usePrices: ({ mints }) => market.prices(mints),
      usePriceHistory: ({ mint, range }) => market.history(mint, range),
      usePools: ({ mint }) => market.pools(mint),
      useGlobalMarket: () => market.global(),
      useCallLog: () => market.calls(),
    };
  }
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      return abortable(context.signal, async () => {
        const read = readers(context, name)[name] as (p: DataHookParams<N>, c: DataReadContext) => DataHookResult<N> | Promise<DataHookResult<N>>;
        return structuredClone(await read(structuredClone(params), context));
      });
    },
  };
}
