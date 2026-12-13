/**
 * Briefing computation and five-section rendering (PLAN section 3.7, screen S25).
 *
 * Computes NAV, Changes, Breaches, Pending, and Agent actions from treasury snapshots, positions,
 * market readings, policy evaluations, proposals, and run records. Every figure carries its source
 * and age; any missing source is shown as missing and never filled in. All outside text is escaped,
 * and model-written summaries stay behind `LlmProvider` and off by default.
 */
import {
  AddressSchema,
  BRIEFING_BLOCKS,
  BriefingSchema,
  ProposalViewSchema,
} from "@opensquadron/contracts";
import { hasDistinctHosts } from "@opensquadron/intel";
import type {
  Address,
  AssetRef,
  Briefing,
  BriefingAgentRow,
  BriefingBreach,
  BriefingChange,
  BriefingPending,
  BriefingSummary,
  Exact,
  ExposureLine,
  Finding,
  FindingVerdict,
  PerpPosition,
  ProposalView,
  Reading,
  Source,
  UnixMs,
  ValuedBalance,
} from "@opensquadron/contracts";
import type { PolicyEvaluation } from "@opensquadron/contracts/agentic";
import { DEFAULT_STABLE_ASSETS, breaches as policyBreaches, evaluate } from "@opensquadron/policy";
import {
  abs,
  add,
  calculateTreasuryValuation,
  calculateRunwayMonths,
  compare,
  divide,
  fromRaw,
  multiply,
  normalize,
  subtract,
  sum,
  valueBalance,
} from "@opensquadron/risk";
import { isAuditableProposal } from "../audit/index.ts";
import type { NamedLlmProvider } from "../llm/index.ts";
import { DEFAULT_MAX_AGE_MS, USDC_MINT, assetKey } from "../tools/index.ts";
import {
  escapeOutsideText,
  safeAssetLabel,
  sanitizeAssetRef,
  sanitizeSummaryText,
} from "./escape.ts";
import {
  BRIEFING_SECTION_TITLES,
  COINGECKO_ATTRIBUTION,
  formatAgentRow,
  formatBreachValue,
  formatBriefingTimestampUtc,
  formatChangeRow,
  formatExactFixed,
  formatPendingRow,
  formatRuleLabel,
  formatRunway,
  formatShortDateUtc,
  formatSourcesList,
  formatUsd,
  provenanceFromReading,
} from "./format.ts";
import type {
  BaselineProposalState,
  BriefingAttribution,
  BriefingBaseline,
  BriefingFigure,
  BriefingGap,
  BriefingInput,
  BriefingSummaryFacts,
  FigureProvenance,
  RenderedBriefing,
  RenderedBriefingRow,
  RenderedBriefingSection,
} from "./types.ts";

const WORK_PRECISION = { places: 8, rounding: "halfEven" } as const;

/** Deterministic briefing identifier from its UTC timestamp. */
export function briefingIdFromTime(at: UnixMs): string {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `briefing-${y}-${m}-${day}-${hh}${mm}${ss}Z`;
}

// The Squads reader verifies the account bytes. Keep evidence bound to this
// squadron and proposal when a briefing source supplies or enriches a page.
function proposalsWithEvidence(multisig: Address, rows: readonly ProposalView[]): ProposalView[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.index)) duplicates.add(row.index);
    seen.add(row.index);
  }
  return rows.filter(p => {
    if (!ProposalViewSchema.safeParse(p).success || p.multisig !== multisig || duplicates.has(p.index) ||
        !p.read.match || !hasDistinctHosts(p.read.endpoints)) return false;
    const addresses = [multisig, p.pdas.proposal, p.pdas.transaction];
    return new Set(addresses).size === 3 &&
      addresses.every(address => p.read.accounts.some(receipt => receipt.address === address));
  });
}

const NO_DECISIONS = "No open votes or approvals in this snapshot.";

function oldestAge(sources: readonly FigureProvenance[]): number | null {
  if (sources.length === 0) return null;
  let max = sources[0]!.ageMs;
  for (let i = 1; i < sources.length; i++) {
    if (sources[i]!.ageMs > max) max = sources[i]!.ageMs;
  }
  return max;
}

function dedupeProvenance(sources: readonly FigureProvenance[]): FigureProvenance[] {
  const bySource = new Map<Source, FigureProvenance>();
  for (const s of sources) {
    const existing = bySource.get(s.source);
    if (!existing || s.ageMs > existing.ageMs || (s.stale && !existing.stale)) {
      bySource.set(s.source, s);
    }
  }
  return [...bySource.values()].sort((a, b) => {
    if (a.source === b.source) return 0;
    if (a.source === "coingecko") return -1;
    if (b.source === "coingecko") return 1;
    if (a.source === "chain") return 1;
    if (b.source === "chain") return -1;
    return a.source < b.source ? -1 : 1;
  });
}

function worstVerdict(findings: readonly Finding[] | undefined): FindingVerdict | undefined {
  if (!findings || findings.length === 0) return undefined;
  if (findings.some((f) => f.verdict === "stop")) return "stop";
  if (findings.some((f) => f.verdict === "review")) return "review";
  return "pass";
}

function defaultAssetForMint(mint: Address | "SOL"): AssetRef {
  if (mint === "SOL") return { mint: "SOL", symbol: "SOL", decimals: 9 };
  if (mint === USDC_MINT) return { mint: USDC_MINT, symbol: "USDC", decimals: 6 };
  const verified = assetKey(mint);
  return verified !== mint ? { mint, symbol: verified, decimals: 8 } : { mint, decimals: 0 };
}

function collectPrices(
  market: BriefingInput["market"],
  balances: readonly ValuedBalance[] | null,
): Record<string, Reading<Exact>> {
  const out: Record<string, Reading<Exact>> = {};
  if (market === null) return out;
  if (market !== undefined) {
    for (const [mint, reading] of Object.entries(market.prices)) {
      out[mint] = reading;
    }
    return out;
  }
  if (balances !== null) {
    for (const b of balances) {
      if (b.holder === "vault" && b.price !== undefined && !Object.hasOwn(out, b.asset.mint)) {
        out[b.asset.mint] = b.price;
      }
    }
  }
  return out;
}

function collectPreviousPrices(previous: BriefingBaseline): Record<string, Reading<Exact>> {
  const out: Record<string, Reading<Exact>> = {};
  if (previous.prices) {
    for (const [mint, reading] of Object.entries(previous.prices)) {
      out[mint] = reading;
    }
  }
  if (previous.balances) {
    for (const b of previous.balances) {
      if (b.holder === "vault" && b.price !== undefined && !Object.hasOwn(out, b.asset.mint)) {
        out[b.asset.mint] = b.price;
      }
    }
  }
  return out;
}

/** Captures a reusable baseline snapshot from the current briefing inputs for the next briefing's diffs. */
export function captureBaseline(input: {
  at: UnixMs;
  navUsd?: Exact | null;
  balances?: readonly ValuedBalance[] | null;
  prices?: Readonly<Record<string, Reading<Exact>>>;
  positions?: readonly PerpPosition[] | null;
  proposals?: readonly Pick<ProposalView, "index" | "status" | "stale">[] | null;
}): BriefingBaseline {
  const prices = input.prices
    ? Object.fromEntries(Object.entries(input.prices).map(([k, v]) => [k, { ...v }]))
    : undefined;
  const proposals: BaselineProposalState[] | undefined = input.proposals
    ? input.proposals.map((p) => ({ index: p.index, status: p.status, stale: p.stale }))
    : undefined;
  return {
    at: input.at,
    ...(input.navUsd !== undefined ? { navUsd: input.navUsd } : {}),
    ...(prices !== undefined ? { prices } : {}),
    ...(input.balances ? { balances: input.balances.map((b) => ({ ...b, asset: sanitizeAssetRef(b.asset) })) } : {}),
    ...(input.positions ? { positions: input.positions.map((p) => ({ ...p, symbol: escapeOutsideText(p.symbol, 32) })) } : {}),
    ...(proposals !== undefined ? { proposals } : {}),
  };
}

interface TemplateSummaryArgs {
  previousAt: UnixMs | null;
  navUsd: Exact | null;
  changeUsd: Exact | null;
  runwayMonths: Exact | undefined;
  breaches: readonly BriefingBreach[] | null;
  pending: readonly BriefingPending[] | null;
  agent: readonly BriefingAgentRow[] | null;
  gaps: readonly BriefingGap[];
}

/** Deterministic rule-mode summary written solely from exact computed figures. */
export function writeTemplateSummary(args: TemplateSummaryArgs): BriefingSummary {
  const sentences: string[] = [];

  if (args.navUsd === null) {
    const missingNav = args.gaps.filter((g) => g.section === "nav").map((g) => g.reason);
    const detail = missingNav[0] ? ` ${missingNav[0]}` : "";
    sentences.push(`NAV is unavailable because required source data is missing.${detail}`);
  } else if (args.changeUsd !== null && args.previousAt !== null) {
    const since = formatShortDateUtc(args.previousAt);
    const cmp = compare(args.changeUsd, "0");
    if (cmp > 0) {
      sentences.push(`NAV rose ${formatUsd(args.changeUsd)} to ${formatUsd(args.navUsd)} since ${since}.`);
    } else if (cmp < 0) {
      sentences.push(`NAV fell ${formatUsd(abs(args.changeUsd))} to ${formatUsd(args.navUsd)} since ${since}.`);
    } else {
      sentences.push(`NAV held steady at ${formatUsd(args.navUsd)} since ${since}.`);
    }
  } else {
    const runwaySuffix = args.runwayMonths !== undefined ? ` with ${formatRunway(args.runwayMonths)} of runway` : "";
    sentences.push(`NAV is ${formatUsd(args.navUsd)}${runwaySuffix}.`);
  }

  const parts: string[] = [];
  if (args.breaches === null) {
    parts.push("policy checks are unavailable");
  } else if (args.breaches.length === 0) {
    parts.push("all policy rules hold");
  } else if (args.breaches.length === 1) {
    const b = args.breaches[0]!;
    parts.push(`${formatRuleLabel(b.rule)} is in breach`);
  } else {
    parts.push(`${args.breaches.length} policy rules are in breach`);
  }

  if (args.pending === null) {
    parts.push("pending proposals are unavailable");
  } else if (args.pending.length === 0) {
    parts.push("no open votes or approvals in this snapshot");
  } else if (args.pending.length === 1) {
    const p = args.pending[0]!;
    parts.push(`proposal #${p.transactionIndex} ${p.status === "approved" ? "is approved" : "awaits votes"}`);
  } else {
    parts.push(`${args.pending.length} decisions appear in this snapshot`);
  }

  if (args.agent !== null && args.agent.length > 0) {
    const proposed = args.agent.filter((a) => a.status === "proposed");
    if (proposed.length === 1 && proposed[0]!.transactionIndex !== undefined) {
      parts.push(`agent proposed #${proposed[0]!.transactionIndex}`);
    } else if (proposed.length > 1) {
      parts.push(`agent created ${proposed.length} proposals`);
    }
  }

  if (parts.length > 0) {
    for (const part of parts) sentences.push(`${part.charAt(0).toUpperCase()}${part.slice(1)}.`);
  }

  return { text: sentences.join(" "), writer: "template" };
}

/** Deterministic plain-text rendering of the five briefing sections, provenance, and summary. */
export function renderBriefingText(rendered: Omit<RenderedBriefing, "text">): string {
  const lines: string[] = [];
  const headerRange = rendered.previousAt !== null
    ? `${formatBriefingTimestampUtc(rendered.at)} (since ${formatShortDateUtc(rendered.previousAt)})`
    : formatBriefingTimestampUtc(rendered.at);
  lines.push(`Briefing ${headerRange}`);

  for (const section of rendered.sections) {
    lines.push("", section.title);
    if (section.status === "missing") {
      for (const reason of section.missingReasons) {
        lines.push(`- Missing: ${reason}`);
      }
      for (const row of section.rows) {
        const src = formatSourcesList(row.sources);
        const tail = src.length > 0 ? ` (${src})` : "";
        lines.push(`- ${row.label}: ${row.value}${tail}`);
      }
    } else if (section.rows.length === 0) {
      lines.push(`- ${section.emptyText ?? "None"}`);
    } else {
      for (const row of section.rows) {
        const src = formatSourcesList(row.sources);
        const tail = src.length > 0 ? ` (${src})` : "";
        lines.push(`- ${row.label}: ${row.value}${tail}`);
      }
    }
    if (section.attribution) {
      lines.push(`  ${section.attribution.text} (${section.attribution.url})`);
    }
  }

  lines.push("", "Agent's summary", rendered.summary.text);
  return lines.join("\n");
}

function exposureBetaMap(valuedBalances: readonly ValuedBalance[]) {
  const betaMap: Record<string, { asset: string; beta: Exact }> = {};
  for (const b of valuedBalances) {
    const key = assetKey(b.asset.mint);
    if (key !== b.asset.mint) betaMap[b.asset.mint] = { asset: key, beta: "1" };
  }
  return betaMap;
}

/**
 * Computes and renders a five-section briefing from run records, policy, positions, proposals,
 * and market readings.
 *
 * - Every figure carries its source and age.
 * - Any missing source is explicitly marked missing and never filled in.
 * - All outside text (token names, memos, vault names, errors, model text) is escaped.
 * - Model-written summaries stay behind `LlmProvider` and off by default (`useModelSummary` must be `true`).
 */
export async function buildBriefing(input: BriefingInput): Promise<RenderedBriefing> {
  const multisig = AddressSchema.parse(input.multisig);
  const at = input.at;
  if (!Number.isSafeInteger(at) || at < 0) {
    throw new RangeError("Briefing timestamp `at` must be a non-negative safe integer");
  }
  const maxAgeMs = Math.min(input.maxAgeMs ?? DEFAULT_MAX_AGE_MS, DEFAULT_MAX_AGE_MS);
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) {
    throw new RangeError("maxAgeMs must be a positive safe integer");
  }

  const id = input.id !== undefined ? escapeOutsideText(input.id, 64) : briefingIdFromTime(at);
  if (id.length === 0) throw new RangeError("Briefing id must be non-empty");

  const previous = input.previous ?? null;
  if (previous !== null && (!Number.isSafeInteger(previous.at) || previous.at < 0)) {
    throw new RangeError("Previous briefing timestamp must be a non-negative safe integer");
  }
  const previousAt = previous !== null ? previous.at : null;

  const snapshot = input.snapshot !== undefined ? input.snapshot : (input.treasury?.snapshot ?? null);
  const rawBalances = input.balances !== undefined ? input.balances : (input.treasury?.balances ?? null);
  const rawPositions = input.positions !== undefined ? input.positions : (input.treasury?.positions ?? null);
  const idleEquity = input.idleEquity ?? input.treasury?.idleEquity ?? [];
  const proposals = input.proposals == null ? null : proposalsWithEvidence(multisig, input.proposals);
  const proposalsIncomplete = proposals?.length !== input.proposals?.length;
  const proposalsOld = input.proposalsObservedAt !== undefined && provenanceFromReading(
    { source: "chain", observedAt: input.proposalsObservedAt, stale: false }, at, maxAgeMs,
  ).stale;
  const treasuryObservedAt = input.treasuryObservedAt ?? input.treasury?.observedAt ?? at;
  const slot = snapshot?.slot;

  const chainProvenance = provenanceFromReading(
    { source: "chain", observedAt: treasuryObservedAt, ...(slot !== undefined ? { slot } : {}), stale: false },
    at,
    maxAgeMs,
  );

  const figures: BriefingFigure[] = [];
  const gaps: BriefingGap[] = [];

  // ---- 1. NAV ----

  const navMissingReasons: string[] = [];
  if (!snapshot || snapshot.multisig !== multisig || chainProvenance.stale) {
    const reason = chainProvenance.stale
      ? `Treasury readings are out of date (${chainProvenance.label}).`
      : "A matching squadron snapshot is missing.";
    navMissingReasons.push(reason);
    gaps.push({ section: "nav", source: "snapshot", reason });
  }
  const currentPrices = collectPrices(input.market, rawBalances);
  const valuedBalances: ValuedBalance[] = [];
  const priceProvenances: FigureProvenance[] = [];
  const stableAssets = input.stableAssets ?? DEFAULT_STABLE_ASSETS;
  const stableSet = new Set(stableAssets);
  let unpricedStable = false;

  if (rawBalances === null) {
    const reason = "Vault balances source is missing.";
    navMissingReasons.push(reason);
    gaps.push({ section: "nav", source: "balances", reason });
  } else {
    if (input.market === null) {
      const reason = "Market price source is missing.";
      if (rawBalances.some((b) => b.holder === "vault" && b.amount !== "0")) {
        navMissingReasons.push(reason);
      }
      gaps.push({ section: "nav", source: "market", reason });
    }
    const missingAssets: string[] = [];
    for (const row of rawBalances) {
      if (row.holder !== "vault") continue;
      if (snapshot !== null && !snapshot.vaults.some((v) => v.index === row.vaultIndex && v.address === row.owner)) {
        const reason = `Holding of ${safeAssetLabel(row.asset)} does not belong to a squadron vault.`;
        navMissingReasons.push(reason);
        gaps.push({ section: "nav", source: "balances", reason });
        continue;
      }
      if (row.amount === "0") continue;
      const price = Object.hasOwn(currentPrices, row.asset.mint) ? currentPrices[row.asset.mint] : undefined;
      if (price === undefined || compare(price.value, "0") <= 0) {
        const label = safeAssetLabel(row.asset);
        missingAssets.push(label);
        if (stableSet.has(assetKey(row.asset.mint))) unpricedStable = true;
        continue;
      }
      const prov = provenanceFromReading(price, at, maxAgeMs);
      priceProvenances.push(prov);
      if (prov.stale) {
        const reason = `The price for ${safeAssetLabel(row.asset)} is out of date (${prov.label}).`;
        navMissingReasons.push(reason);
        gaps.push({ section: "nav", source: "market", reason });
        if (stableSet.has(assetKey(row.asset.mint))) unpricedStable = true;
        continue;
      }
      valuedBalances.push(valueBalance({ ...row, asset: sanitizeAssetRef(row.asset), price }));
    }
    if (missingAssets.length > 0 && input.market !== null) {
      const uniqueMissing = [...new Set(missingAssets)];
      const marketGaps = (input.market?.gaps ?? [])
        .map((g) => escapeOutsideText(g, 160))
        .filter((g) => g.length > 0);
      const suffix = marketGaps.length > 0 ? ` (${marketGaps[0]})` : "";
      const reason = `Missing price for ${uniqueMissing.join(", ")}.${suffix}`;
      navMissingReasons.push(reason);
      gaps.push({ section: "nav", source: "market", reason });
    }
  }

  if (rawPositions === null) {
    const reason = "Positions source is missing.";
    navMissingReasons.push(reason);
    gaps.push({ section: "nav", source: "positions", reason });
  }

  const posProvenances = (rawPositions ?? []).map(p => provenanceFromReading({
    source: p.venue, observedAt: treasuryObservedAt, ...(slot !== undefined ? { slot } : {}), stale: chainProvenance.stale,
  }, at, maxAgeMs));
  const idleSources = idleEquity.map(row => provenanceFromReading({
    source: row.venue, observedAt: row.observedAt, slot: row.slot, stale: false,
  }, at, maxAgeMs));
  if (idleSources.some(source => source.stale)) {
    const reason = "The Phoenix margin reading is out of date.";
    navMissingReasons.push(reason);
    gaps.push({ section: "nav", source: "positions", reason });
  }
  const navSources = dedupeProvenance([...priceProvenances, ...posProvenances, ...idleSources, chainProvenance]);
  const priceSources = dedupeProvenance([...priceProvenances, chainProvenance]).map(p => p.source);

  let exactNavUsd: Exact | null = null;
  let exposure: ExposureLine[] = [];
  if (navMissingReasons.length === 0 && snapshot && rawPositions) {
    try {
      const valuation = calculateTreasuryValuation(snapshot, valuedBalances, rawPositions, at,
        exposureBetaMap(valuedBalances), WORK_PRECISION, idleEquity);
      exactNavUsd = valuation.navUsd;
      exposure = valuation.exposure;
    } catch {
      const reason = "Net treasury equity cannot be verified. Check venue positions, accrued fees and settlement.";
      navMissingReasons.push(reason);
      gaps.push({ section: "nav", source: "valuation", reason });
    }
  }
  const navUsd = exactNavUsd === null ? null : formatExactFixed(exactNavUsd, 2, "halfEven");
  const navMissing = navUsd === null;

  const coingeckoUsed = priceSources.includes("coingecko");
  const rawAttr = input.market?.attribution;
  const attribution: BriefingAttribution | undefined = coingeckoUsed
    ? (rawAttr && /^https:\/\//.test(rawAttr.url)
        ? { text: escapeOutsideText(rawAttr.text, 96) || COINGECKO_ATTRIBUTION.text, url: rawAttr.url }
        : COINGECKO_ATTRIBUTION)
    : undefined;

  figures.push({
    key: "nav.total",
    label: "NAV",
    value: navUsd,
    display: navUsd !== null ? formatUsd(navUsd) : "Missing",
    missing: navUsd === null,
    ...(navUsd === null ? { missingReason: navMissingReasons.join(" ") } : {}),
    sources: navSources,
    oldestAgeMs: oldestAge(navSources),
    stale: navSources.some((s) => s.stale),
  });

  // NAV change since previous briefing
  let changeUsd: Exact | null = null;
  const navRows: RenderedBriefingRow[] = [];
  if (navUsd !== null) {
    navRows.push({ label: "NAV", value: formatUsd(navUsd), sources: navSources });
    if (idleEquity.length > 0) {
      navRows.push({ label: "Included Phoenix margin", value: formatUsd(sum(idleEquity.map(row => row.valueUsd))),
        sources: dedupeProvenance(idleSources) });
    }
  }
  if (previous !== null) {
    if (navUsd !== null && previous.navUsd !== undefined && previous.navUsd !== null) {
      const prevFixed = formatExactFixed(previous.navUsd, 2, "halfEven");
      changeUsd = formatExactFixed(subtract(navUsd, prevFixed), 2, "halfEven");
      const changeDisplay = `${formatUsd(changeUsd, { signed: true })} since ${formatShortDateUtc(previous.at)}`;
      figures.push({
        key: "nav.change",
        label: "Change",
        value: changeUsd,
        display: changeDisplay,
        missing: false,
        sources: navSources,
        oldestAgeMs: oldestAge(navSources),
        stale: navSources.some((s) => s.stale),
      });
      navRows.push({ label: "Change", value: changeDisplay, sources: navSources });
    } else if (navUsd !== null) {
      const reason = "Previous briefing NAV is missing.";
      gaps.push({ section: "nav", source: "previous", reason });
      figures.push({
        key: "nav.change",
        label: "Change",
        value: null,
        display: "Missing",
        missing: true,
        missingReason: reason,
        sources: [],
        oldestAgeMs: null,
        stale: false,
      });
      navRows.push({ label: "Change", value: `Missing (${reason})`, missing: true, sources: [] });
    }
  }

  // Runway
  const monthlySpendUsd = input.monthlySpendUsd ?? input.policy?.monthlySpendUsd;
  if (monthlySpendUsd !== undefined && compare(monthlySpendUsd, "0") < 0) {
    throw new RangeError("Monthly spend cannot be negative");
  }
  let runwayMonths: Exact | undefined;
  let liquidReservesUsd: Exact | null = null;
  if (rawBalances !== null && !unpricedStable && input.market !== null && snapshot?.multisig === multisig &&
      !chainProvenance.stale && !gaps.some(g => g.source === "balances")) {
    const stableBalances = valuedBalances.filter((b) => stableSet.has(assetKey(b.asset.mint)));
    liquidReservesUsd = sum(stableBalances.map((b) => b.valueUsd!));
  }

  if (monthlySpendUsd === undefined) {
    const reason = "Policy monthly spend is missing.";
    gaps.push({ section: "nav", source: "policy", reason });
    figures.push({
      key: "nav.runway",
      label: "Runway",
      value: null,
      display: "Missing",
      missing: true,
      missingReason: reason,
      sources: [],
      oldestAgeMs: null,
      stale: false,
    });
    navRows.push({ label: "Runway", value: "Missing (No policy)", missing: true, sources: [] });
  } else if (compare(monthlySpendUsd, "0") > 0) {
    if (liquidReservesUsd === null) {
      const reason = "Liquid reserves cannot be valued because a price or balance source is missing.";
      figures.push({
        key: "nav.runway",
        label: "Runway",
        value: null,
        display: "Missing",
        missing: true,
        missingReason: reason,
        sources: [],
        oldestAgeMs: null,
        stale: false,
      });
      navRows.push({ label: "Runway", value: "Missing (Unpriced reserves)", missing: true, sources: [] });
    } else {
      const stableProv = dedupeProvenance([
        ...valuedBalances
          .filter((b) => stableSet.has(assetKey(b.asset.mint)) && b.price !== undefined)
          .map((b) => provenanceFromReading(b.price!, at, maxAgeMs)),
        chainProvenance,
      ]);
      const rawRunway = calculateRunwayMonths(liquidReservesUsd, monthlySpendUsd, { places: 1, rounding: "floor" });
      if (rawRunway !== undefined) {
        runwayMonths = formatExactFixed(rawRunway, 1, "floor");
        figures.push({
          key: "nav.runway",
          label: "Runway",
          value: runwayMonths,
          display: formatRunway(runwayMonths),
          missing: false,
          sources: stableProv,
          oldestAgeMs: oldestAge(stableProv),
          stale: stableProv.some((s) => s.stale),
        });
        navRows.push({ label: "Runway", value: formatRunway(runwayMonths), sources: stableProv });
      }
    }
  }

  const navSection: RenderedBriefingSection = {
    id: "nav",
    title: BRIEFING_SECTION_TITLES.nav,
    status: navMissing ? "missing" : "ok",
    missingReasons: navMissingReasons,
    rows: navRows,
    ...(attribution ? { attribution } : {}),
  };

  // ---- 2. Changes ----

  const changes: BriefingChange[] = [];
  const changeRows: RenderedBriefingRow[] = [];
  const changesMissingReasons: string[] = [];

  if (previous !== null) {
    if (input.market === null) {
      const reason = "Price changes unavailable because market price source is missing.";
      changesMissingReasons.push(reason);
      gaps.push({ section: "changes", source: "market", reason });
    }
    if (rawBalances === null && previous.balances !== undefined) {
      const reason = "Balance changes unavailable because vault balances source is missing.";
      changesMissingReasons.push(reason);
      gaps.push({ section: "changes", source: "balances", reason });
    }
    if (rawPositions === null && previous.positions !== undefined) {
      const reason = "Position changes unavailable because positions source is missing.";
      changesMissingReasons.push(reason);
      gaps.push({ section: "changes", source: "positions", reason });
    }
    if ((!proposals || proposalsIncomplete || proposalsOld) && previous.proposals !== undefined) {
      const reason = "Proposal changes need a current, verified proposal list.";
      changesMissingReasons.push(reason);
      gaps.push({ section: "changes", source: "proposals", reason });
    }

    const assetMeta = new Map<string, AssetRef>();
    for (const b of previous.balances ?? []) {
      if (b.holder === "vault") assetMeta.set(b.asset.mint, sanitizeAssetRef(b.asset));
    }
    for (const b of rawBalances ?? []) {
      if (b.holder === "vault") assetMeta.set(b.asset.mint, sanitizeAssetRef(b.asset));
    }

    // 2a. Price changes
    const prevPrices = collectPreviousPrices(previous);
    if (input.market !== null && Object.keys(prevPrices).length > 0) {
      const missingPrevMints = Object.keys(prevPrices).filter((mint) => !Object.hasOwn(currentPrices, mint));
      if (missingPrevMints.length > 0) {
        const labels = missingPrevMints.map((mint) => safeAssetLabel(assetMeta.get(mint) ?? defaultAssetForMint(mint)));
        const reason = `Price changes unavailable for ${labels.join(", ")} because current price is missing.`;
        changesMissingReasons.push(reason);
        gaps.push({ section: "changes", source: "market", reason });
      }
    }
    const priceChanges: { change: Extract<BriefingChange, { kind: "price" }>; sources: FigureProvenance[] }[] = [];
    for (const [mint, currReading] of Object.entries(currentPrices)) {
      const prevReading = Object.hasOwn(prevPrices, mint) ? prevPrices[mint] : undefined;
      if (prevReading === undefined) continue;
      if (compare(prevReading.value, "0") <= 0 || compare(currReading.value, "0") < 0) continue;
      const pct = divide(
        multiply(subtract(currReading.value, prevReading.value), "100"),
        prevReading.value,
        { places: 2, rounding: "halfEven" },
      );
      if (compare(pct, "0") === 0) continue;
      const asset = assetMeta.get(mint) ?? defaultAssetForMint(mint);
      const prov = provenanceFromReading(currReading, at, maxAgeMs);
      priceChanges.push({
        change: {
          kind: "price",
          asset: sanitizeAssetRef(asset),
          changePct: normalize(pct),
          link: { to: "asset", mint: asset.mint },
        },
        sources: [prov],
      });
    }
    priceChanges.sort(
      (a, b) =>
        compare(abs(b.change.changePct), abs(a.change.changePct)) ||
        (a.change.asset.mint < b.change.asset.mint ? -1 : a.change.asset.mint > b.change.asset.mint ? 1 : 0),
    );
    for (const item of priceChanges) {
      changes.push(item.change);
      const formatted = formatChangeRow(item.change);
      changeRows.push({ ...formatted, sources: item.sources, link: item.change.link });
      figures.push({
        key: `change.price.${item.change.asset.mint}`,
        label: formatted.label,
        value: item.change.changePct,
        display: formatted.value,
        missing: false,
        sources: item.sources,
        oldestAgeMs: oldestAge(item.sources),
        stale: item.sources.some((s) => s.stale),
        link: item.change.link,
      });
    }

    // 2b. Vault balance changes
    if (rawBalances !== null && previous.balances !== undefined) {
      const sumVaults = (list: readonly ValuedBalance[]): Map<string, { vaultIndex: number; asset: AssetRef; units: Exact }> => {
        const map = new Map<string, { vaultIndex: number; asset: AssetRef; units: Exact }>();
        for (const b of list) {
          if (b.holder !== "vault") continue;
          const key = `${b.vaultIndex}:${b.asset.mint}`;
          const units = fromRaw(b.amount, b.asset.decimals);
          const existing = map.get(key);
          if (existing) {
            existing.units = add(existing.units, units);
          } else {
            map.set(key, { vaultIndex: b.vaultIndex, asset: sanitizeAssetRef(b.asset), units });
          }
        }
        return map;
      };
      const prevMap = sumVaults(previous.balances);
      const currMap = sumVaults(rawBalances);
      const allKeys = [...new Set([...prevMap.keys(), ...currMap.keys()])].sort((a, b) => {
        const [av = "0", am = ""] = a.split(":");
        const [bv = "0", bm = ""] = b.split(":");
        return Number(av) - Number(bv) || (am < bm ? -1 : am > bm ? 1 : 0);
      });
      for (const key of allKeys) {
        const curr = currMap.get(key);
        const prev = prevMap.get(key);
        const ref = curr ?? prev!;
        const delta = subtract(curr?.units ?? "0", prev?.units ?? "0");
        if (compare(delta, "0") === 0) continue;
        const change: Extract<BriefingChange, { kind: "balance" }> = {
          kind: "balance",
          vaultIndex: ref.vaultIndex,
          asset: ref.asset,
          amount: normalize(delta),
          link: { to: "vault", vaultIndex: ref.vaultIndex },
        };
        changes.push(change);
        const formatted = formatChangeRow(change);
        const sources = [chainProvenance];
        changeRows.push({ ...formatted, sources, link: change.link });
        figures.push({
          key: `change.balance.${change.vaultIndex}.${change.asset.mint}`,
          label: `${formatted.label} ${safeAssetLabel(change.asset)}`,
          value: change.amount,
          display: formatted.value,
          missing: false,
          sources,
          oldestAgeMs: oldestAge(sources),
          stale: chainProvenance.stale,
          link: change.link,
        });
      }
    }

    // 2c. Position changes
    if (rawPositions !== null && previous.positions !== undefined) {
      const posKey = (p: PerpPosition): string => `${p.venue}:${p.account}:${escapeOutsideText(p.symbol, 32)}`;
      const prevPos = new Map(previous.positions.map((p) => [posKey(p), p]));
      const currPos = new Map(rawPositions.map((p) => [posKey(p), p]));
      const liquidated = new Set(input.liquidatedAccounts ?? []);
      const posKeys = [...new Set([...prevPos.keys(), ...currPos.keys()])].sort();
      for (const key of posKeys) {
        const prev = prevPos.get(key);
        const curr = currPos.get(key);
        const emitPos = (p: PerpPosition, event: Extract<BriefingChange, { kind: "position" }>["event"]) => {
          const symbol = escapeOutsideText(p.symbol, 32) || "PERP";
          const change: Extract<BriefingChange, { kind: "position" }> = {
            kind: "position",
            venue: p.venue,
            symbol,
            side: p.side,
            event,
            link: { to: "position", venue: p.venue, account: p.account },
          };
          changes.push(change);
          const formatted = formatChangeRow(change);
          const prov = provenanceFromReading(
            { source: p.venue, observedAt: treasuryObservedAt, ...(slot !== undefined ? { slot } : {}), stale: false },
            at,
            maxAgeMs,
          );
          changeRows.push({ ...formatted, sources: [prov], link: change.link });
        };
        if (!prev && curr) {
          emitPos(curr, "opened");
        } else if (prev && !curr) {
          const isLiq = liquidated.has(prev.account) || compare(prev.health, "0") <= 0;
          emitPos(prev, isLiq ? "liquidated" : "closed");
        } else if (prev && curr) {
          if (prev.side !== curr.side) {
            emitPos(prev, "closed");
            emitPos(curr, "opened");
          } else {
            const cmp = compare(curr.sizeBase, prev.sizeBase);
            if (cmp > 0) emitPos(curr, "increased");
            else if (cmp < 0) emitPos(curr, "reduced");
          }
        }
      }
    }

    // 2d. Proposal status changes
    if (proposals && !proposalsIncomplete && !proposalsOld) {
      const prevPropMap = previous.proposals !== undefined
        ? new Map(previous.proposals.map((p) => [p.index, p]))
        : null;
      const changedProps = proposals
        .filter((p) => {
          if (prevPropMap !== null) {
            const prev = prevPropMap.get(p.index);
            return prev === undefined || prev.status !== p.status;
          }
          return p.statusAt > previous.at;
        })
        .sort((a, b) => (BigInt(a.index) < BigInt(b.index) ? -1 : BigInt(a.index) > BigInt(b.index) ? 1 : 0));

      for (const p of changedProps) {
        const change: Extract<BriefingChange, { kind: "proposal" }> = {
          kind: "proposal",
          transactionIndex: p.index,
          status: p.status,
          link: { to: "proposal", transactionIndex: p.index },
        };
        changes.push(change);
        const formatted = formatChangeRow(change);
        const propSlot = p.read.accounts.find(receipt => receipt.address === p.pdas.proposal)?.slot;
        const prov = provenanceFromReading(
          {
            source: "chain",
            observedAt: input.proposalsObservedAt ?? p.statusAt,
            ...(propSlot !== undefined ? { slot: propSlot } : {}),
            stale: false,
          },
          at,
          maxAgeMs,
        );
        changeRows.push({ ...formatted, sources: [prov], link: change.link });
      }
    }
  }

  const changesSection: RenderedBriefingSection = {
    id: "changes",
    title: BRIEFING_SECTION_TITLES.changes,
    status: changesMissingReasons.length > 0 ? "missing" : changeRows.length > 0 ? "ok" : "empty",
    missingReasons: changesMissingReasons,
    rows: changeRows,
    ...(changeRows.length === 0
      ? { emptyText: previous === null ? "First briefing" : "No changes since last briefing" }
      : {}),
  };

  // ---- 3. Breaches ----

  const breachMissingReasons: string[] = [];
  let computedEvaluations: readonly PolicyEvaluation[] | null = null;

  if (input.evaluations !== undefined && input.evaluations !== null) {
    computedEvaluations = input.evaluations;
  } else if (input.policy === undefined || input.policy === null) {
    const reason = "Policy is missing.";
    breachMissingReasons.push(reason);
    gaps.push({ section: "breaches", source: "policy", reason });
  } else if (snapshot === null) {
    const reason = "Squadron snapshot is missing.";
    breachMissingReasons.push(reason);
    gaps.push({ section: "breaches", source: "snapshot", reason });
  } else if (navMissing || exactNavUsd === null || rawPositions === null || liquidReservesUsd === null) {
    const reason = "Treasury valuation is missing; policy rules cannot be evaluated.";
    breachMissingReasons.push(reason);
    gaps.push({ section: "breaches", source: "valuation", reason });
  } else {
    const valueByAsset: Record<string, Exact> = {};
    for (const b of valuedBalances) {
      const key = assetKey(b.asset.mint);
      valueByAsset[key] = add(valueByAsset[key] ?? "0", b.valueUsd!);
    }
    const concentration = compare(exactNavUsd, "0") > 0
      ? Object.entries(valueByAsset)
          .map(([asset, value]) => ({
            asset,
            value,
            sharePct: divide(multiply(value, "100"), exactNavUsd, WORK_PRECISION),
          }))
          .sort((a, b) => compare(b.value, a.value) || (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0))
          .map(({ asset, sharePct }) => ({ asset, sharePct }))
      : [];
    const leverage = compare(exactNavUsd, "0") > 0
      ? divide(sum(exposure.map((e) => e.grossUsd)), exactNavUsd, WORK_PRECISION)
      : "0";
    computedEvaluations = evaluate(input.policy, {
      snapshot,
      risk: { liquidReservesUsd, exposure, concentration, leverage },
      stableAssets: [...stableAssets],
      ...(input.policyExtras ?? {}),
    });
  }

  const breachList: BriefingBreach[] = [];
  const breachRows: RenderedBriefingRow[] = [];
  if (computedEvaluations !== null) {
    for (const ev of policyBreaches(computedEvaluations)) {
      const safeRule = escapeOutsideText(ev.rule, 96);
      const item: BriefingBreach = {
        rule: safeRule,
        current: normalize(ev.current),
        limit: normalize(ev.limit),
        onChain: ev.onChain,
        link: { to: "policy", rule: safeRule },
      };
      breachList.push(item);
      const sources = item.onChain ? [chainProvenance] : (navSources.length > 0 ? navSources : [chainProvenance]);
      const label = formatRuleLabel(item.rule);
      const value = formatBreachValue(item);
      breachRows.push({ label, value, sources, link: item.link });
      figures.push({
        key: `breach.${item.rule}`,
        label,
        value: item.current,
        display: value,
        missing: false,
        sources,
        oldestAgeMs: oldestAge(sources),
        stale: sources.some((s) => s.stale),
        link: item.link,
      });
    }
  }

  const breachesSection: RenderedBriefingSection = {
    id: "breaches",
    title: BRIEFING_SECTION_TITLES.breaches,
    status: computedEvaluations === null ? "missing" : breachRows.length > 0 ? "ok" : "empty",
    missingReasons: breachMissingReasons,
    rows: breachRows,
    ...(computedEvaluations !== null && breachRows.length === 0 ? { emptyText: "All rules hold" } : {}),
  };

  // ---- 4. Pending ----

  const pendingMissingReasons: string[] = [];
  const pendingList: BriefingPending[] = [];
  const pendingRows: RenderedBriefingRow[] = [];

  if (!proposals || proposalsIncomplete || proposalsOld) {
    const reason = !proposals ? "Couldn’t verify the full proposal list. Refresh to try again."
      : proposalsIncomplete ? "Some proposal accounts could not be verified. Refresh to check the full list."
      : "The proposal list is out of date. Refresh before acting.";
    pendingMissingReasons.push(reason);
    gaps.push({ section: "pending", source: "proposals", reason });
  }
  if (proposals) {
    // Drafts count toward treasury totals. The briefing lists only votes and approvals.
    const decisions = proposals
      .filter(isAuditableProposal)
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "approved" ? -1 : 1;
        return BigInt(a.index) < BigInt(b.index) ? -1 : BigInt(a.index) > BigInt(b.index) ? 1 : 0;
      });
    for (const p of decisions) {
      const item: BriefingPending = {
        transactionIndex: p.index,
        status: p.status,
        link: { to: "proposal", transactionIndex: p.index },
      };
      pendingList.push(item);
      const formatted = formatPendingRow(item, p, proposalsOld || input.proposalsObservedAt === undefined ? undefined : at);
      const propSlot = p.read.accounts.find(receipt => receipt.address === p.pdas.proposal)?.slot;
      const prov = provenanceFromReading(
        {
          source: "chain",
          observedAt: input.proposalsObservedAt ?? p.statusAt,
          ...(propSlot !== undefined ? { slot: propSlot } : {}),
          stale: false,
        },
        at,
        maxAgeMs,
      );
      pendingRows.push({ ...formatted, sources: [prov], link: item.link });
    }
  }

  const pendingSection: RenderedBriefingSection = {
    id: "pending",
    title: BRIEFING_SECTION_TITLES.pending,
    status: pendingMissingReasons.length > 0 ? "missing" : pendingRows.length > 0 ? "ok" : "empty",
    missingReasons: pendingMissingReasons,
    rows: pendingRows,
    ...(pendingMissingReasons.length === 0 && pendingRows.length === 0 ? { emptyText: NO_DECISIONS } : {}),
  };

  // ---- 5. Agent ----

  const agentMissingReasons: string[] = [];
  const agentEntries: { row: BriefingAgentRow; sources: FigureProvenance[] }[] = [];

  if (input.runs === undefined || input.runs === null) {
    const reason = "Agent run records are missing.";
    agentMissingReasons.push(reason);
    gaps.push({ section: "agent", source: "runs", reason });
  } else {
    const seenRunIds = new Set<string>();

    for (const audit of input.audits ?? []) {
      if (audit.multisig !== undefined && audit.multisig !== input.multisig) continue;
      if (audit.at > at) continue;
      if (previousAt !== null && audit.at <= previousAt) continue;
      const safeRunId = escapeOutsideText(audit.runId, 64);
      if (safeRunId.length === 0 || seenRunIds.has(safeRunId)) continue;
      seenRunIds.add(safeRunId);
      const verdict = audit.verdict ?? worstVerdict(audit.findings);
      const row: BriefingAgentRow = {
        runId: safeRunId,
        at: audit.at,
        status: "checked",
        transactionIndex: audit.transactionIndex,
        ...(verdict !== undefined ? { verdict } : {}),
        link: { to: "run", runId: safeRunId },
      };
      const auditSources = (audit.findings ?? []).flatMap((f) =>
        f.sources.map((s) => provenanceFromReading(s, at, maxAgeMs)),
      );
      const sources = auditSources.length > 0
        ? dedupeProvenance(auditSources)
        : [provenanceFromReading({ source: "chain", observedAt: audit.at, stale: false }, at, maxAgeMs)];
      agentEntries.push({ row, sources });
    }

    for (const run of input.runs) {
      if (run.multisig !== input.multisig) continue;
      if (input.runId !== undefined && run.runId === input.runId) continue;
      if (run.at > at) continue;
      if (previousAt !== null && run.at <= previousAt) continue;
      const safeRunId = escapeOutsideText(run.runId, 64);
      if (safeRunId.length === 0 || seenRunIds.has(safeRunId)) continue;
      seenRunIds.add(safeRunId);
      const row: BriefingAgentRow = {
        runId: safeRunId,
        at: run.at,
        status: run.status,
        ...(run.proposal ? { transactionIndex: run.proposal.index } : {}),
        link: { to: "run", runId: safeRunId },
      };
      const runSources = run.inputs.map((r) => provenanceFromReading(r, at, maxAgeMs));
      const sources = runSources.length > 0
        ? dedupeProvenance(runSources)
        : [provenanceFromReading({ source: "chain", observedAt: run.at, stale: false }, at, maxAgeMs)];
      agentEntries.push({ row, sources });
    }

    agentEntries.sort(
      (a, b) => a.row.at - b.row.at || (a.row.runId < b.row.runId ? -1 : a.row.runId > b.row.runId ? 1 : 0),
    );
  }

  const agentList: BriefingAgentRow[] = agentEntries.map((e) => e.row);
  const agentRows: RenderedBriefingRow[] = agentEntries.map((e) => ({
    ...formatAgentRow(e.row),
    sources: e.sources,
    link: e.row.link,
  }));

  const agentSection: RenderedBriefingSection = {
    id: "agent",
    title: BRIEFING_SECTION_TITLES.agent,
    status: agentMissingReasons.length > 0 ? "missing" : agentRows.length > 0 ? "ok" : "empty",
    missingReasons: agentMissingReasons,
    rows: agentRows,
    ...(agentMissingReasons.length === 0 && agentRows.length === 0 ? { emptyText: "No agent runs" } : {}),
  };

  // ---- Summary (deterministic by default; optional LlmProvider behind explicit opt-in) ----

  const templateSummary = writeTemplateSummary({
    previousAt,
    navUsd,
    changeUsd,
    runwayMonths,
    breaches: computedEvaluations === null ? null : breachList,
    pending: pendingMissingReasons.length > 0 ? null : pendingList,
    agent: agentMissingReasons.length > 0 ? null : agentList,
    gaps,
  });

  let summary: BriefingSummary = templateSummary;
  const namedLlm = input.llm as Partial<NamedLlmProvider> | undefined;
  if (input.useModelSummary === true && input.llm !== undefined && namedLlm?.providerId !== "none") {
    const facts: BriefingSummaryFacts = {
      multisig: input.multisig,
      at,
      previousAt,
      navUsd: navUsd ?? "missing",
      changeUsd: previous === null ? null : (changeUsd ?? "missing"),
      runwayMonths: monthlySpendUsd === undefined ? "missing" : (runwayMonths ?? null),
      priceSources,
      changesCount: changes.length,
      breaches: computedEvaluations === null
        ? "missing"
        : breachList.map((b) => ({ rule: b.rule, current: b.current, limit: b.limit, onChain: b.onChain })),
      pending: pendingMissingReasons.length > 0
        ? "missing"
        : pendingList.map((p) => ({ transactionIndex: p.transactionIndex, status: p.status })),
      agentRuns: agentMissingReasons.length > 0
        ? "missing"
        : agentList.map((a) => ({
            runId: a.runId,
            status: a.status,
            ...(a.transactionIndex !== undefined ? { transactionIndex: a.transactionIndex } : {}),
            ...(a.verdict !== undefined ? { verdict: a.verdict } : {}),
          })),
      missingSources: gaps.map((g) => `${g.section}: ${g.reason}`),
    };
    try {
      const modelText = sanitizeSummaryText(await input.llm.write("briefing", facts));
      if (modelText.length > 0) {
        summary = { text: modelText, writer: "model" };
      }
    } catch {
      // Model failure falls back to the deterministic template summary.
      summary = templateSummary;
    }
  }

  // ---- Contract Briefing (only when NAV is genuinely computable) ----

  const safeRunId = input.runId !== undefined ? escapeOutsideText(input.runId, 64) : undefined;
  // The stored contract cannot mark a partial or expired pending list.
  const briefing: Briefing | null = navUsd !== null && pendingMissingReasons.length === 0
    ? BriefingSchema.parse({
        id,
        multisig: input.multisig,
        at,
        previousAt,
        ...(safeRunId && safeRunId.length > 0 ? { runId: safeRunId } : {}),
        nav: {
          navUsd,
          changeUsd,
          ...(runwayMonths !== undefined ? { runwayMonths } : {}),
          priceSources,
        },
        changes,
        breaches: breachList,
        pending: pendingList,
        agent: agentList,
        summary,
      })
    : null;

  const sections = [
    navSection,
    changesSection,
    breachesSection,
    pendingSection,
    agentSection,
  ] as const;

  // Verify block ordering matches contract BRIEFING_BLOCKS invariant.
  for (let i = 0; i < BRIEFING_BLOCKS.length; i++) {
    if (sections[i]!.id !== BRIEFING_BLOCKS[i]) {
      throw new Error(`Briefing section order mismatch at index ${i}`);
    }
  }

  const partial: Omit<RenderedBriefing, "text"> = {
    id,
    multisig,
    at,
    previousAt,
    ...(safeRunId && safeRunId.length > 0 ? { runId: safeRunId } : {}),
    sections,
    figures,
    gaps,
    briefing,
    summary,
    ...(attribution ? { attribution } : {}),
  };

  return {
    ...partial,
    text: renderBriefingText(partial),
  };
}

/**
 * Renders an existing contract `Briefing` (for example a persisted record or the v1.3 briefing fixture)
 * into a five-section `RenderedBriefing`, escaping any outside text it carries.
 */
export function renderBriefing(
  rawBriefing: Briefing,
  options: {
    attribution?: BriefingAttribution;
    proposals?: readonly ProposalView[];
    gaps?: readonly BriefingGap[];
  } = {},
): RenderedBriefing {
  const b = BriefingSchema.parse(rawBriefing);
  const coingeckoUsed = b.nav.priceSources.includes("coingecko");
  const attribution = coingeckoUsed ? (options.attribution ?? COINGECKO_ATTRIBUTION) : undefined;
  const propByIndex = new Map(proposalsWithEvidence(b.multisig, options.proposals ?? [])
    .filter(p => p.statusAt <= b.at && isAuditableProposal(p)).map((p) => [p.index, p]));

  const navSources: FigureProvenance[] = b.nav.priceSources.map((source) =>
    provenanceFromReading({ source, observedAt: b.at, stale: false }, b.at, DEFAULT_MAX_AGE_MS),
  );

  const navRows: RenderedBriefingRow[] = [
    { label: "NAV", value: formatUsd(b.nav.navUsd), sources: navSources },
  ];
  const figures: BriefingFigure[] = [
    {
      key: "nav.total",
      label: "NAV",
      value: b.nav.navUsd,
      display: formatUsd(b.nav.navUsd),
      missing: false,
      sources: navSources,
      oldestAgeMs: oldestAge(navSources),
      stale: false,
    },
  ];
  if (b.nav.changeUsd !== null && b.previousAt !== null) {
    const changeDisplay = `${formatUsd(b.nav.changeUsd, { signed: true })} since ${formatShortDateUtc(b.previousAt)}`;
    navRows.push({ label: "Change", value: changeDisplay, sources: navSources });
    figures.push({
      key: "nav.change",
      label: "Change",
      value: b.nav.changeUsd,
      display: changeDisplay,
      missing: false,
      sources: navSources,
      oldestAgeMs: oldestAge(navSources),
      stale: false,
    });
  }
  if (b.nav.runwayMonths !== undefined) {
    navRows.push({ label: "Runway", value: formatRunway(b.nav.runwayMonths), sources: navSources });
    figures.push({
      key: "nav.runway",
      label: "Runway",
      value: b.nav.runwayMonths,
      display: formatRunway(b.nav.runwayMonths),
      missing: false,
      sources: navSources,
      oldestAgeMs: oldestAge(navSources),
      stale: false,
    });
  }

  const navSection: RenderedBriefingSection = {
    id: "nav",
    title: BRIEFING_SECTION_TITLES.nav,
    status: "ok",
    missingReasons: [],
    rows: navRows,
    ...(attribution ? { attribution } : {}),
  };

  const changeRows: RenderedBriefingRow[] = b.changes.map((c) => {
    const formatted = formatChangeRow(c);
    const src: Source = c.kind === "position" ? c.venue : (c.kind === "price" ? (b.nav.priceSources[0] ?? "chain") : "chain");
    return {
      ...formatted,
      sources: [provenanceFromReading({ source: src, observedAt: b.at, stale: false }, b.at, DEFAULT_MAX_AGE_MS)],
      link: c.link,
    };
  });
  const changesSection: RenderedBriefingSection = {
    id: "changes",
    title: BRIEFING_SECTION_TITLES.changes,
    status: changeRows.length > 0 ? "ok" : "empty",
    missingReasons: [],
    rows: changeRows,
    ...(changeRows.length === 0
      ? { emptyText: b.previousAt === null ? "First briefing" : "No changes since last briefing" }
      : {}),
  };

  const breachRows: RenderedBriefingRow[] = b.breaches.map((br) => ({
    label: formatRuleLabel(br.rule),
    value: formatBreachValue(br),
    sources: br.onChain
      ? [provenanceFromReading({ source: "chain", observedAt: b.at, stale: false }, b.at, DEFAULT_MAX_AGE_MS)]
      : navSources,
    link: br.link,
  }));
  const breachesSection: RenderedBriefingSection = {
    id: "breaches",
    title: BRIEFING_SECTION_TITLES.breaches,
    status: breachRows.length > 0 ? "ok" : "empty",
    missingReasons: [],
    rows: breachRows,
    ...(breachRows.length === 0 ? { emptyText: "All rules hold" } : {}),
  };

  const pendingMissingReasons = (options.gaps ?? []).filter(g => g.section === "pending").map(g => escapeOutsideText(g.reason));
  const pendingRows: RenderedBriefingRow[] = b.pending.map((p) => ({
    ...formatPendingRow(p, propByIndex.get(p.transactionIndex)),
    sources: [provenanceFromReading({ source: "chain", observedAt: b.at, stale: false }, b.at, DEFAULT_MAX_AGE_MS)],
    link: p.link,
  }));
  const pendingSection: RenderedBriefingSection = {
    id: "pending",
    title: BRIEFING_SECTION_TITLES.pending,
    status: pendingMissingReasons.length > 0 ? "missing" : pendingRows.length > 0 ? "ok" : "empty",
    missingReasons: pendingMissingReasons,
    rows: pendingRows,
    ...(pendingMissingReasons.length === 0 && pendingRows.length === 0 ? { emptyText: NO_DECISIONS } : {}),
  };

  const agentRows: RenderedBriefingRow[] = b.agent.map((a) => ({
    ...formatAgentRow(a),
    sources: [provenanceFromReading({ source: "chain", observedAt: a.at, stale: false }, b.at, DEFAULT_MAX_AGE_MS)],
    link: a.link,
  }));
  const agentSection: RenderedBriefingSection = {
    id: "agent",
    title: BRIEFING_SECTION_TITLES.agent,
    status: agentRows.length > 0 ? "ok" : "empty",
    missingReasons: [],
    rows: agentRows,
    ...(agentRows.length === 0 ? { emptyText: "No agent runs" } : {}),
  };

  const summary: BriefingSummary = b.summary !== null && pendingMissingReasons.length === 0
    ? { text: sanitizeSummaryText(b.summary.text), writer: b.summary.writer }
    : writeTemplateSummary({
        previousAt: b.previousAt,
        navUsd: b.nav.navUsd,
        changeUsd: b.nav.changeUsd,
        runwayMonths: b.nav.runwayMonths,
        breaches: b.breaches,
        pending: pendingMissingReasons.length > 0 ? null : b.pending,
        agent: b.agent,
        gaps: options.gaps ?? [],
      });

  const partial: Omit<RenderedBriefing, "text"> = {
    id: escapeOutsideText(b.id, 64),
    multisig: b.multisig,
    at: b.at,
    previousAt: b.previousAt,
    ...(b.runId !== undefined ? { runId: escapeOutsideText(b.runId, 64) } : {}),
    sections: [navSection, changesSection, breachesSection, pendingSection, agentSection] as const,
    figures,
    gaps: [...(options.gaps ?? [])],
    briefing: b,
    summary,
    ...(attribution ? { attribution } : {}),
  };

  return {
    ...partial,
    text: renderBriefingText(partial),
  };
}
