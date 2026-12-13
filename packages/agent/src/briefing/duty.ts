/**
 * Server-side briefing duty runner (PLAN section 3.7, duty c: write a briefing).
 *
 * Reads the squadron snapshot, balances, positions, market prices, signed policy, proposals, and
 * append-only run records, then builds and renders a five-section briefing. Any source that fails or
 * is unconfigured is passed as missing (never filled in or fabricated). Persists complete briefings
 * alongside their baseline to `BriefingStore` so the next briefing computes exact deltas.
 */
import type {
  Address,
  Exact,
  MarketData,
  PerpPosition,
  ProposalView,
  Reading,
  SquadronSnapshot,
  UnixMs,
  ValuedBalance,
} from "@opensquadron/contracts";
import type { AgentRunRecord, LlmProvider, Policy } from "@opensquadron/contracts/agentic";
import type { NamedLlmProvider } from "../llm/index.ts";
import type { AgentAuditStore } from "../runner/index.ts";
import { USDC, DEFAULT_MAX_AGE_MS } from "../tools/index.ts";
import type { PolicyExtras, TreasurySource } from "../tools/index.ts";
import { buildBriefing, captureBaseline } from "./compute.ts";
import { checkedTreasuryTime, type IdleVenueEquity } from "@opensquadron/risk";
import type {
  BriefingAuditCheck,
  BriefingMarketInput,
  BriefingStore,
  RenderedBriefing,
} from "./types.ts";

export interface BriefingDutyOptions {
  multisig: Address;
  /** Recheck the duty before storing a completed briefing. */
  isPaused?: () => boolean | Promise<boolean>;
  /** Reads squadron snapshot, vault balances, and venue positions from chain. */
  source?: TreasurySource | null;
  /** Market data adapter for asset prices. `null` or omitted treats market prices as missing unless balances carry prices. */
  market?: MarketData | null;
  /** Loads the member-signed policy. */
  policy?: () => Promise<Policy | null> | Policy | null;
  /** Loads recent activity and every older open decision. Return null if coverage is incomplete. */
  proposals?: (snapshot: SquadronSnapshot | null) => Promise<ProposalView[] | null> | ProposalView[] | null;
  /** Append-only audit store from the agent runner. */
  auditStore?: AgentAuditStore | null;
  /** Optional auditor duty check records since the previous briefing. */
  audits?: (since: UnixMs | null, at: UnixMs) => Promise<BriefingAuditCheck[]> | BriefingAuditCheck[];
  /** Optional store of historical briefings (used to load previous baseline and append the new briefing). */
  briefingStore?: BriefingStore;
  /** Optional planner/model interface, off by default unless `useModelSummary` is `true`. */
  llm?: LlmProvider | NamedLlmProvider;
  useModelSummary?: boolean;
  policyExtras?: PolicyExtras;
  stableAssets?: readonly string[];
  liquidatedAccounts?: readonly Address[];
  maxAgeMs?: number;
  now?: () => UnixMs;
  id?: string;
  runId?: string;
}

function errorReason(error: unknown): string {
  if (error instanceof Error && /\bHTTP 429\b/.test(error.message)) return "HTTP 429 rate limited";
  return "request failed";
}

async function readRunsFromStore(store: AgentAuditStore, multisig: Address): Promise<AgentRunRecord[]> {
  const events = await store.readEvents(multisig);
  const runs: AgentRunRecord[] = [];
  for (const event of events) {
    if (event.kind === "run") runs.push(event.record);
  }
  return runs;
}

/** Executes one briefing duty pass, rendering all five sections and persisting the baseline when complete. */
export async function runBriefingDuty(options: BriefingDutyOptions): Promise<RenderedBriefing> {
  const clock = options.now ?? Date.now;

  const previousEntry = options.briefingStore ? await options.briefingStore.latest(options.multisig) : null;
  const previous = previousEntry?.baseline ?? null;

  // 1. Treasury snapshot, balances, and positions (each isolated so a partial outage stays explicit).
  let snapshot: SquadronSnapshot | null = null;
  let balances: ValuedBalance[] | null = null;
  let positions: PerpPosition[] | null = null;
  let idleEquity: readonly IdleVenueEquity[] = [];
  let treasuryObservedAt: UnixMs = clock();

  if (options.source) {
    try {
      const candidate = await options.source.snapshot(options.multisig);
      if (candidate.multisig === options.multisig) snapshot = candidate;
    } catch {
      snapshot = null;
    }
    if (snapshot !== null) {
      const source = options.source;
      const current = snapshot;
      const [balRes, posRes] = await Promise.allSettled([
        (async () => source.balancesWithEvidence ? source.balancesWithEvidence(current)
          : { balances: await source.balances(current), observedAt: treasuryObservedAt })(),
        (async () => source.positionsWithEvidence ? source.positionsWithEvidence(current)
          : { positions: await source.positions(current), observedAt: treasuryObservedAt })(),
      ]);
      const completed = clock();
      if (balRes.status === "fulfilled") {
        try {
          treasuryObservedAt = Math.min(treasuryObservedAt, checkedTreasuryTime(balRes.value, completed));
          balances = balRes.value.balances;
        } catch { balances = null; }
      }
      if (posRes.status === "fulfilled") {
        try {
          const rows = "idleEquity" in posRes.value ? posRes.value.idleEquity ?? [] : [];
          treasuryObservedAt = Math.min(treasuryObservedAt, checkedTreasuryTime(posRes.value, completed),
            ...rows.map(row => checkedTreasuryTime(row, completed)));
          idleEquity = rows;
          positions = posRes.value.positions;
        } catch { positions = null; }
      }
    }
  }

  // 2. Market prices for all held assets (never fills in missing prices).
  let marketInput: BriefingMarketInput | null | undefined;
  let capturedPrices: Record<string, Reading<Exact>> | undefined;

  if (options.market === null) {
    marketInput = null;
  } else if (options.market !== undefined) {
    const held = balances !== null
      ? [...new Set(balances.filter((b) => b.holder === "vault" && b.amount !== "0").map((b) => b.asset.mint))]
      : [];
    const mints = held.length > 0 ? [...new Set([...held, USDC.mint])] : [];
    if (mints.length === 0) {
      marketInput = {
        prices: {},
        observedAt: clock(),
        ...(options.market.attribution ? { attribution: options.market.attribution } : {}),
      };
      capturedPrices = {};
    } else {
      try {
        const prices = await options.market.prices(mints);
        capturedPrices = prices;
        marketInput = {
          prices,
          observedAt: clock(),
          ...(options.market.attribution ? { attribution: options.market.attribution } : {}),
        };
      } catch (error) {
        marketInput = {
          prices: {},
          gaps: [`${options.market.id} prices: ${errorReason(error)}`],
          observedAt: clock(),
          ...(options.market.attribution ? { attribution: options.market.attribution } : {}),
        };
      }
    }
  } else {
    // No market adapter passed: use prices attached on balances if present, otherwise market stays missing.
    marketInput = undefined;
  }

  // 3. Policy
  let policy: Policy | null = null;
  let policyUnavailable = false;
  if (options.policy) {
    try {
      policy = await options.policy();
    } catch {
      policy = null;
      policyUnavailable = true;
    }
  }

  // 4. Proposals
  let proposals: ProposalView[] | null = null;
  let proposalsObservedAt: UnixMs | undefined;
  if (options.proposals) {
    try {
      // The first record in a multi-page history can be much older than the final response.
      const started = clock();
      proposals = await options.proposals(snapshot);
      proposalsObservedAt = started;
    } catch {
      proposals = null;
    }
  }

  // 5. Agent run records & optional auditor checks
  let runs: AgentRunRecord[] | null = null;
  if (options.auditStore) {
    try {
      runs = await readRunsFromStore(options.auditStore, options.multisig);
    } catch {
      runs = null;
    }
  }

  let audits: BriefingAuditCheck[] | undefined;
  if (options.audits) {
    try {
      audits = await options.audits(previous?.at ?? null, clock());
    } catch {
      audits = undefined;
    }
  }

  const at = clock();
  const rendered = await buildBriefing({
    multisig: options.multisig,
    at,
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    snapshot,
    balances,
    positions,
    idleEquity,
    treasuryObservedAt,
    ...(marketInput !== undefined ? { market: marketInput } : {}),
    policy,
    ...(options.policyExtras ? { policyExtras: options.policyExtras } : {}),
    ...(options.stableAssets ? { stableAssets: options.stableAssets } : {}),
    proposals,
    ...(proposalsObservedAt !== undefined ? { proposalsObservedAt } : {}),
    runs,
    ...(audits ? { audits } : {}),
    previous,
    ...(options.liquidatedAccounts ? { liquidatedAccounts: options.liquidatedAccounts } : {}),
    maxAgeMs: options.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
    ...(options.llm ? { llm: options.llm } : {}),
    useModelSummary: options.useModelSummary ?? false,
  });

  // A stored Briefing cannot distinguish unavailable sections from known empty lists.
  // Keep the rendered explanation, then retry without advancing the baseline.
  if (policyUnavailable || (options.proposals && proposals === null) || (options.auditStore && runs === null)
      || (options.audits && !audits) || await options.isPaused?.()) return { ...rendered, briefing: null };
  if (options.briefingStore && rendered.briefing !== null) {
    const baseline = captureBaseline({
      at,
      navUsd: rendered.briefing.nav.navUsd,
      ...(capturedPrices ? { prices: capturedPrices } : {}),
      balances,
      positions,
      proposals,
    });
    await options.briefingStore.append({
      briefing: rendered.briefing,
      baseline,
    });
  }

  return rendered;
}
