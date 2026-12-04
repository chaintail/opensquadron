import "./runtime.ts";
import {
  AddressSchema, ExactSchema, FindingSchema, PerpMarketSchema, PerpPositionSchema, RiskReportSchema,
  SettlementSchema, U64Schema, ValuedBalanceSchema,
} from "@opensquadron/contracts";
import type {
  Address, DataHookName, DataHookParams, DataHookResult, Finding, PerpsVenue, ProposalView, Sig,
  SquadronSnapshot, U64, ValuedBalance,
} from "@opensquadron/contracts";
import { SolanaRpc, decodeLookupTable } from "@opensquadron/solana";
import { healthFindings, loadProposals, loadSquadron, proposalPda, transactionPda } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
import { decodeConfigTransaction, decodeInstructions, decompileStoredMessage, parseStoredMessage } from "@opensquadron/decode";
import type { DataProvider, DataReadContext, DataReaders } from "../api/provider.ts";
import { abortable, LiveDataError, unavailable } from "./errors.ts";
import { bytes, verifiedRpc } from "./verified.ts";
import { vaultBalances } from "./balances.ts";
import type { LiveRpc } from "./balances.ts";
import { liveMarket } from "./market.ts";
import type { LiveMarketOptions } from "./market.ts";
import { portfolio } from "./portfolio.ts";
import type { PortfolioInput, TreasuryProjection } from "./portfolio.ts";
import { tokenMetadata } from "./metadata.ts";

export interface LiveProviderOptions extends LiveMarketOptions {
  /** Inject an RPC client, or supply two independent hosts to construct one per request. */
  rpc?: LiveRpc;
  rpcEndpoints?: [string, string];
  venues: ReturnType<typeof createVenueRegistry>;
  /** Imported addresses; discovery can replace this supplier once its gate is settled. */
  squadrons: readonly Address[] | ((context: DataReadContext) => Promise<Address[]>);
  vaultIndexes?: number[];
  agentKeys?: Address[];
  now?: () => number;
  maxProposalPages?: number;
  /** Complete account equity, counted once per venue account, including flat portfolios. */
  venueBalances?: (snapshot: SquadronSnapshot, context: DataReadContext) => Promise<ValuedBalance[]>;
  treasury?: (input: PortfolioInput, context: DataReadContext) => Promise<TreasuryProjection>;
  intel?: (proposal: ProposalView, context: DataReadContext) => Promise<Finding[]>;
  executionSignature?: (proposal: ProposalView, context: DataReadContext) => Promise<Sig | null>;
}

/** Browser projections. Every signing operation must make its own fresh, device-side verified read. */
export function createLiveProvider(options: LiveProviderOptions): DataProvider {
  if (!options.rpc && !options.rpcEndpoints) throw new Error("Two RPC endpoints or an RPC client are required");
  if (options.rpcEndpoints && new URL(options.rpcEndpoints[0]).hostname === new URL(options.rpcEndpoints[1]).hostname) {
    throw new Error("Verification requires independent RPC hosts");
  }
  const maxPages = options.maxProposalPages ?? 20;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new RangeError("Invalid proposal page bound");
  // Snapshot startup configuration; neither caller mutation nor query cache supplies chain evidence.
  const imported = typeof options.squadrons === "function" ? options.squadrons : [...options.squadrons];
  const vaultIndexes = options.vaultIndexes ? [...options.vaultIndexes] : undefined;
  const agentKeys = options.agentKeys ? [...options.agentKeys] : undefined;

  function readers(context: DataReadContext): DataReaders {
    const { signal } = context;
    const transport = options.fetch ?? globalThis.fetch;
    const discovery = options.rpc ?? new SolanaRpc(options.rpcEndpoints!, {
      batchSize: 1,
      fetch: (url, init) => transport(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }),
    });
    const rpc = verifiedRpc(discovery, signal);
    // SQ-01 treats its GPA rows as discovery only and verifies the selected page itself.
    const proposalRpc = { ...rpc, getProgramAccounts: (...args: Parameters<LiveRpc["getProgramAccounts"]>) => {
      signal.throwIfAborted();
      return discovery.getProgramAccounts(...args);
    } };
    const now = (options.now ?? Date.now)();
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
      return once(`snapshot:${multisig}`, () => loadSquadron(rpc, multisig, { vaultIndexes, agentKeys }));
    }
    async function decode(proposal: ProposalView): Promise<ProposalView> {
      if (proposal.kind === "config") {
        // The ConfigTransaction itself, read from both endpoints, worded against the squadron as it
        // stands now (members, threshold and spending limits); the proposer's rights raise their flags.
        const minContextSlot = Math.max(0, ...proposal.read.accounts.map(a => a.slot));
        const address = transactionPda(proposal.multisig, proposal.index);
        const [squadron, info] = await Promise.all([snapshot(proposal.multisig), rpc.getAccount(address, { minContextSlot })]);
        if (!info) throw new LiveDataError("NOT_FOUND", `Config transaction not found: ${address}`);
        const decoded = decodeConfigTransaction(info, squadron);
        if (decoded.index !== proposal.index) throw new LiveDataError("INVALID_DATA", `Config transaction index mismatch: ${address}`);
        return { ...proposal, actions: decoded.actions, flags: [...proposal.flags, ...decoded.flags] };
      }
      if (!proposal.innerMessageB64) {
        // The batch decoder is a separate task. Preserve evidence and visibly flag the gap.
        return { ...proposal, flags: [...proposal.flags, { code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory",
          evidence: { kind: proposal.kind, reason: "Transaction actions have not been decoded" } }] };
      }
      // SQ-01 serializes ProposalView.innerMessageB64 with transactionMessageBeet (SmallVec).
      const message = parseStoredMessage(bytes(proposal.innerMessageB64), "compact");
      const addresses = message.addressTableLookups.map(t => t.accountKey.toBase58());
      const minContextSlot = Math.max(0, ...proposal.read.accounts.map(a => a.slot));
      const tables = await once(`tables:${minContextSlot}:${addresses.join(",")}`, () => rpc.getAccounts(addresses, { minContextSlot }));
      const lookupTables = tables.map((info, i) => {
        if (!info) throw new LiveDataError("NOT_FOUND", `Lookup table not found: ${addresses[i]}`);
        return decodeLookupTable(info);
      });
      const instructions = decompileStoredMessage(message, { lookupTables });
      const metadata = await once(`metadata:${minContextSlot}:${JSON.stringify(instructions.map(ix => [ix.programId, ...ix.keys.map(k => k.pubkey)]))}`,
        () => tokenMetadata(rpc, instructions, minContextSlot));
      const actions: ProposalView["actions"] = [];
      const flags: ProposalView["flags"] = [...proposal.flags];
      for (const ix of instructions) {
        let decoded = null;
        for (const venue of options.venues.list()) { decoded = venue.decode(ix); if (decoded) break; }
        if (decoded) actions.push(decoded);
        else {
          const result = decodeInstructions([ix], metadata);
          actions.push(...result.actions); flags.push(...result.flags);
        }
      }
      return { ...proposal, actions, flags };
    }
    function proposals(multisig: Address): Promise<ProposalView[]> {
      return once(`proposals:${multisig}`, async () => {
        const result: ProposalView[] = [];
        let beforeIndex: U64 | undefined;
        for (let page = 0; page < maxPages; page++) {
          signal.throwIfAborted();
          const values = await loadProposals(proposalRpc, multisig, { beforeIndex });
          for (const value of values) result.push(await decode(value));
          if (values.length < 50) return result;
          beforeIndex = values.at(-1)!.index;
        }
        unavailable("Proposal page bound reached; narrow the imported account history");
      });
    }
    async function proposal(multisig: Address, index: U64) {
      AddressSchema.parse(multisig); U64Schema.parse(index);
      if (!await rpc.getAccount(proposalPda(multisig, index))) throw new LiveDataError("NOT_FOUND", "Proposal not found");
      const beforeIndex = BigInt(index) === 0xffff_ffff_ffff_ffffn ? undefined : (BigInt(index) + 1n).toString();
      const values = await loadProposals(proposalRpc, multisig, { beforeIndex, limit: 1 });
      if (values[0]?.index !== index) throw new LiveDataError("NOT_FOUND", "Proposal not found");
      return decode(values[0]);
    }
    function positions(multisig: Address) {
      return once(`positions:${multisig}`, async () => {
        const s = await snapshot(multisig);
        return (await Promise.all(s.vaults.flatMap(vault => options.venues.list().map(async venue => {
          const rows = PerpPositionSchema.array().parse(await venue.positions({ rpc, now }, vault.address));
          if (rows.some(p => p.owner !== vault.address || p.venue !== venue.id)) throw new LiveDataError("INVALID_DATA", "Position owner or venue differs");
          return rows;
        })))).flat();
      });
    }
    function balances(multisig: Address, vaultIndex?: number) {
      return once(`balances:${multisig}:${vaultIndex}`, async () => vaultBalances(await snapshot(multisig), rpc, discovery, market, vaultIndex));
    }
    async function projection(multisig: Address, monthlySpendUsd?: string) {
      if (monthlySpendUsd !== undefined) ExactSchema.parse(monthlySpendUsd);
      const [s, b, p, ps] = await Promise.all([snapshot(multisig), balances(multisig), positions(multisig), proposals(multisig)]);
      if (p.length && !options.venueBalances) unavailable("Complete venue account equity is required for NAV");
      const equity = options.venueBalances ? ValuedBalanceSchema.array().parse(await options.venueBalances(s, context)) : [];
      if (equity.some(row => row.holder === "vault" || !s.vaults.some(v => v.index === row.vaultIndex))) throw new LiveDataError("INVALID_DATA", "Invalid venue equity attribution");
      const input: PortfolioInput = { snapshot: s, balances: [...b, ...equity], positions: p,
        pendingCount: ps.filter(p => !p.stale && ["draft", "active", "approved"].includes(p.status)).length, now,
        ...(monthlySpendUsd === undefined ? {} : { monthlySpendUsd }) };
      return portfolio(input, await options.treasury?.(input, context));
    }
    return {
      async useSquadrons() {
        const addresses = typeof imported === "function" ? await imported(context) : imported;
        return Promise.all([...new Set(addresses)].map(async multisig => {
          const [s, ps] = await Promise.all([snapshot(multisig), proposals(multisig)]);
          const health = healthFindings(s, { proposals: ps }, { now, endpoint: rpc.endpoint });
          return { multisig, threshold: s.threshold, memberCount: s.members.length,
            pendingCount: ps.filter(p => !p.stale && ["draft", "active", "approved"].includes(p.status)).length,
            health: health.some(f => f.verdict === "stop") ? "danger" : health.some(f => f.verdict === "review") ? "warn" : "ok" };
        }));
      },
      useSquadron: ({ multisig }) => snapshot(multisig),
      useBalances: ({ multisig, vaultIndex }) => balances(multisig, vaultIndex),
      useOverview: async ({ multisig, monthlySpendUsd }) => (await projection(multisig, monthlySpendUsd)).overview,
      useRisk: async ({ multisig, monthlySpendUsd }) => RiskReportSchema.parse((await projection(multisig, monthlySpendUsd)).risk),
      useProposals: ({ multisig }) => proposals(multisig),
      useProposal: ({ multisig, index }) => proposal(multisig, index),
      usePositions: ({ multisig }) => positions(multisig),
      async useSettlement({ multisig, index }) {
        const p = await proposal(multisig, index);
        const venues = [...new Set(p.actions.flatMap(a => "venue" in a ? [a.venue] : []))];
        if (!venues.length || p.status !== "executed") return null;
        if (venues.length !== 1) unavailable("Settlement requires a single venue proposal");
        const venue = options.venues.get(venues[0]!)!;
        const signature = await options.executionSignature?.(p, context);
        if (!signature) unavailable("An execute signature is required to check settlement");
        return SettlementSchema.parse(await venue.settlement({ rpc, now }, { multisig, transactionIndex: index, actions: p.actions }, signature));
      },
      async useHealth({ multisig }) {
        const [s, ps] = await Promise.all([snapshot(multisig), proposals(multisig)]);
        return healthFindings(s, { proposals: ps }, { now, endpoint: rpc.endpoint });
      },
      async useIntel({ multisig, index }) {
        const p = await proposal(multisig, index);
        if (!options.intel) unavailable("Proposal intelligence is not connected");
        return FindingSchema.array().parse(await options.intel(p, context));
      },
      async useVenueMarkets({ venue }) {
        const adapters = venue ? [options.venues.get(venue) ?? unavailable("Venue is not registered")] : options.venues.list();
        return PerpMarketSchema.array().parse((await Promise.all(adapters.map(v => v.markets({ rpc, now })))).flat());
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
        const read = readers(context)[name] as (p: DataHookParams<N>, c: DataReadContext) => DataHookResult<N> | Promise<DataHookResult<N>>;
        return structuredClone(await read(structuredClone(params), context));
      });
    },
  };
}
