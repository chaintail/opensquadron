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
import { escapeOutsideText } from "./escape.ts";
import type {
  BriefingAuditCheck,
  BriefingMarketInput,
  BriefingStore,
  RenderedBriefing,
} from "./types.ts";

export interface BriefingDutyOptions {
  multisig: Address;
  /** Reads squadron snapshot, vault balances, and venue positions from chain. */
  source?: TreasurySource | null;
  /** Market data adapter for asset prices. `null` or omitted treats market prices as missing unless balances carry prices. */
  market?: MarketData | null;
  /** Loads the member-signed policy. */
  policy?: () => Promise<Policy | null> | Policy | null;
  /** Loads current proposals for the squadron. */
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
  if (error instanceof Error && error.message) return escapeOutsideText(error.message, 160);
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
  const at = clock();

  const previousEntry = options.briefingStore ? await options.briefingStore.latest(options.multisig) : null;
  const previous = previousEntry?.baseline ?? null;

  // 1. Treasury snapshot, balances, and positions (each isolated so a partial outage stays explicit).
  let snapshot: SquadronSnapshot | null = null;
  let balances: ValuedBalance[] | null = null;
  let positions: PerpPosition[] | null = null;
  let treasuryObservedAt: UnixMs = at;

  if (options.source) {
    try {
      snapshot = await options.source.snapshot(options.multisig);
      treasuryObservedAt = clock();
    } catch {
      snapshot = null;
    }
    if (snapshot !== null) {
      const [balRes, posRes] = await Promise.allSettled([
        options.source.balances(snapshot),
        options.source.positions(snapshot),
      ]);
      balances = balRes.status === "fulfilled" ? balRes.value : null;
      positions = posRes.status === "fulfilled" ? posRes.value : null;
      treasuryObservedAt = clock();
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
  if (options.policy) {
    try {
      policy = await options.policy();
    } catch {
      policy = null;
    }
  }

  // 4. Proposals
  let proposals: ProposalView[] | null = null;
  let proposalsObservedAt: UnixMs | undefined;
  if (options.proposals) {
    try {
      proposals = await options.proposals(snapshot);
      proposalsObservedAt = clock();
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
      audits = await options.audits(previous?.at ?? null, at);
    } catch {
      audits = undefined;
    }
  }

  const rendered = await buildBriefing({
    multisig: options.multisig,
    at,
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    snapshot,
    balances,
    positions,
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
