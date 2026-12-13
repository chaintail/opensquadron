/**
 * Exact decimal, age, provenance, and row formatting for the five-section briefing.
 *
 * All money, percentage, and token arithmetic uses `@opensquadron/risk` with explicit named rounding.
 * Product copy follows screen S25 and Cut 2/3 screen rules: numerals with units, no separator dots.
 */
import type {
  BriefingAgentRow,
  BriefingBreach,
  BriefingChange,
  BriefingPending,
  Exact,
  ProposalView,
  Reading,
  Source,
  UnixMs,
} from "@opensquadron/contracts";
import { abs, compare, divide, normalize, quantize } from "@opensquadron/risk";
import { escapeOutsideText, safeAssetLabel, safeMemo } from "./escape.ts";
import type {
  BriefingAttribution,
  BriefingSectionId,
  BriefingSectionTitle,
  FigureProvenance,
} from "./types.ts";

export type ExactRounding = "towardZero" | "awayFromZero" | "floor" | "ceil" | "halfEven";

/** Canonical Coingecko attribution line and link from `docs/listings/coingecko-attribution.md` (G-CG1). */
export const COINGECKO_ATTRIBUTION: BriefingAttribution = {
  text: "Powered by Coingecko API",
  url: "https://www.coingecko.com/en/api/",
};

/** Exact S25 section headers in `BRIEFING_BLOCKS` order. */
export const BRIEFING_SECTION_TITLES: Readonly<Record<BriefingSectionId, BriefingSectionTitle>> = {
  nav: "NAV",
  changes: "Changes",
  breaches: "Breaches",
  pending: "Pending",
  agent: "Agent",
};

/** Provider display names matching Cut 2/3 Reading chip conventions. */
export const SOURCE_LABELS: Readonly<Record<Source, string>> = {
  chain: "Chain",
  coingecko: "Coingecko",
  cmc: "CMC",
  pyth: "Pyth",
  jupiter: "Jupiter",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MINUS = "\u2212";

/** Quantizes `value` with explicit rounding and pads trailing zeros to `places` (exact string, no float). */
export function formatExactFixed(value: Exact, places: number, rounding: ExactRounding): Exact {
  const q = quantize(value, { places, rounding });
  if (places === 0) return q;
  const [whole = "0", frac = ""] = q.split(".");
  return `${whole}.${frac.padEnd(places, "0")}`;
}

function addGrouping(integerPart: string): string {
  return integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Formats an exact USD figure with 2 decimals and thousands separators, using Unicode minus for negatives. */
export function formatUsd(value: Exact, options: { signed?: boolean } = {}): string {
  const fixed = formatExactFixed(value, 2, "halfEven");
  const cmp = compare(fixed, "0");
  const magnitude = formatExactFixed(abs(fixed), 2, "halfEven");
  const [whole = "0", frac = "00"] = magnitude.split(".");
  const body = `$${addGrouping(whole)}.${frac}`;
  if (cmp < 0) return `${MINUS}${body}`;
  if (options.signed && cmp > 0) return `+${body}`;
  return body;
}

/** Formats an exact percentage delta with sign (`+3.2%`, `−2.1%`, `0%`). */
export function formatSignedPct(value: Exact): string {
  const q = quantize(value, { places: 2, rounding: "halfEven" });
  const cmp = compare(q, "0");
  if (cmp < 0) return `${MINUS}${abs(q)}%`;
  if (cmp > 0) return `+${q}%`;
  return "0%";
}

/** Formats a signed token balance delta without truncating sub-cent precision. */
export function formatSignedTokenAmount(value: Exact): string {
  const norm = normalize(value);
  const cmp = compare(norm, "0");
  const magnitude = abs(norm);
  const [whole = "0", frac] = magnitude.split(".");
  const grouped = frac !== undefined ? `${addGrouping(whole)}.${frac}` : addGrouping(whole);
  if (cmp < 0) return `${MINUS}${grouped}`;
  if (cmp > 0) return `+${grouped}`;
  return "0";
}

/** Formats runway months to 1 decimal place (`"8.0 months"`, `"0.6 months"`). */
export function formatRunway(months: Exact): string {
  return `${formatExactFixed(months, 1, "floor")} months`;
}

/** Short UTC date for change comparisons, e.g. `"3 Dec"`. */
export function formatShortDateUtc(at: UnixMs): string {
  const d = new Date(at);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** Compact UTC timestamp for briefing headers, e.g. `"2026-12-04 08:00 UTC"`. */
export function formatBriefingTimestampUtc(at: UnixMs): string {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${hh}:${mm} UTC`;
}

/** Formats reading age in Cut 2/3 chip style (`"12 s"`, `"6 min old"`). */
export function formatAge(ageMs: number, stale: boolean): string {
  const safeMs = Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0;
  let core: string;
  if (safeMs < 60_000) {
    core = `${Math.floor(safeMs / 1000)} s`;
  } else if (safeMs < 3_600_000) {
    core = `${Math.floor(safeMs / 60_000)} min`;
  } else if (safeMs < 86_400_000) {
    core = `${Math.floor(safeMs / 3_600_000)} h`;
  } else {
    core = `${Math.floor(safeMs / 86_400_000)} d`;
  }
  return stale ? `${core} old` : core;
}

/** Formats a provider + age label (`"Coingecko 12 s"` or `"Coingecko 6 min old"`). */
export function formatProvenanceLabel(source: Source, ageMs: number, stale: boolean): string {
  return `${SOURCE_LABELS[source]} ${formatAge(ageMs, stale)}`;
}

/** Builds a `FigureProvenance` from a contract `Reading` at briefing time `at`. */
export function provenanceFromReading(
  reading: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale" | "slot" | "endpoint">,
  at: UnixMs,
  maxAgeMs: number,
): FigureProvenance {
  const stamps = [reading.observedAt, reading.sourceAt ?? reading.observedAt];
  const invalid = stamps.some(t => !Number.isSafeInteger(t) || t <= 0 || t > at);
  const ageMs = invalid ? 0 : at - Math.min(...stamps);
  const stale = reading.stale || invalid || ageMs > maxAgeMs;
  return {
    source: reading.source,
    observedAt: reading.observedAt,
    ...(reading.sourceAt !== undefined ? { sourceAt: reading.sourceAt } : {}),
    ageMs,
    stale,
    ...(reading.slot !== undefined ? { slot: reading.slot } : {}),
    ...(reading.endpoint !== undefined ? { endpoint: reading.endpoint } : {}),
    label: formatProvenanceLabel(reading.source, ageMs, stale),
  };
}

/** Joins deduplicated provenance labels with commas (never separator dots). */
export function formatSourcesList(sources: readonly FigureProvenance[]): string {
  if (sources.length === 0) return "";
  const bySource = new Map<Source, FigureProvenance>();
  for (const s of sources) {
    const existing = bySource.get(s.source);
    if (!existing || s.ageMs > existing.ageMs || (s.stale && !existing.stale)) {
      bySource.set(s.source, s);
    }
  }
  return [...bySource.values()].map((s) => s.label).join(", ");
}

/** Human-readable rule label for S25 Breaches rows, escaping any unknown subject. */
export function formatRuleLabel(rule: string): string {
  const colon = rule.indexOf(":");
  const base = colon >= 0 ? rule.slice(0, colon) : rule;
  const subject = colon >= 0 ? escapeOutsideText(rule.slice(colon + 1), 48) : undefined;
  switch (base) {
    case "runway":
      return "Runway";
    case "singleAsset":
      return subject ? `Single asset ${subject}` : "Single asset";
    case "executionDiscount":
      return "Execution discount";
    case "providerSpread":
      return "Provider spread";
    case "poolImpact":
      return subject ? `Pool impact ${subject}` : "Pool impact";
    case "hedgeBand":
      return subject ? `Hedge band ${subject}` : "Hedge band";
    case "leverage":
      return "Leverage";
    case "allowedPrograms":
      return "Allowed programs";
    case "agentDailyProposals":
      return "Agent daily proposals";
    case "threshold":
      return "Threshold";
    case "timeLock":
      return "Time lock";
    case "agentPermission":
      return subject ? `Agent permission ${subject}` : "Agent permission";
    case "spendingLimit":
      return subject ? `Spending limit ${subject}` : "Spending limit";
    default:
      return escapeOutsideText(rule, 64);
  }
}

/** Formats a policy evaluation figure in the units of its rule. */
export function formatRuleValue(rule: string, value: Exact): string {
  const base = rule.includes(":") ? rule.slice(0, rule.indexOf(":")) : rule;
  switch (base) {
    case "runway":
      return formatRunway(value);
    case "singleAsset":
    case "hedgeBand":
      return `${normalize(value)}%`;
    case "executionDiscount":
    case "providerSpread":
    case "poolImpact": {
      const pct = divide(value, "100", { places: 2, rounding: "halfEven" });
      return `${formatExactFixed(pct, 2, "halfEven")}%`;
    }
    case "leverage":
      return `${normalize(value)}x`;
    case "timeLock":
      return `${normalize(value)} s`;
    default:
      return normalize(value);
  }
}

/** Formats a `BriefingBreach` value string for display. */
export function formatBreachValue(breach: BriefingBreach): string {
  const tag = breach.onChain ? "On-chain" : "Policy";
  return `${formatRuleValue(breach.rule, breach.current)} against limit ${formatRuleValue(breach.rule, breach.limit)} (${tag})`;
}

/** Formats one `BriefingChange` into a label and value pair. */
export function formatChangeRow(change: BriefingChange): { label: string; value: string } {
  switch (change.kind) {
    case "price":
      return {
        label: safeAssetLabel(change.asset),
        value: formatSignedPct(change.changePct),
      };
    case "balance":
      return {
        label: `Vault ${change.vaultIndex}`,
        value: `${formatSignedTokenAmount(change.amount)} ${safeAssetLabel(change.asset)}`,
      };
    case "position":
      return {
        label: `Position ${escapeOutsideText(change.symbol, 32)} ${change.side}`,
        value: `${change.event} (${SOURCE_LABELS[change.venue]})`,
      };
    case "proposal":
      return {
        label: `Proposal #${change.transactionIndex}`,
        value: change.status,
      };
  }
}

/** The current threshold is useful only for a vote still in progress. A time lock
 * describes one requirement. Execution also needs fresh checks by a member. */
export function formatPendingRow(pending: BriefingPending, proposal?: ProposalView, at?: UnixMs): { label: string; value: string } {
  const label = `Proposal #${pending.transactionIndex}`;
  if (!proposal || proposal.index !== pending.transactionIndex || proposal.status !== pending.status) {
    return {
      label,
      value: pending.status === "approved" ? "Approved. Check current timing." : "Active, waiting on votes",
    };
  }
  let statusPart: string;
  if (pending.status === "active") {
    statusPart = `Active (${proposal.approved.length} of ${proposal.threshold} votes)`;
  } else {
    const approved = proposal.stale ? "Approved before a squadron change." : "Approved.";
    const until = proposal.executableAt;
    const timing = at === undefined || until === undefined || until < proposal.statusAt
      ? "Check current timing."
      : at < until ? "The time lock is still in effect."
      : "The time lock has elapsed. Review execution checks.";
    statusPart = `${approved} ${timing}`;
  }
  const memo = safeMemo(proposal.memo);
  return {
    label,
    value: memo ? `${statusPart} ${memo}` : statusPart,
  };
}

function verdictLabel(verdict: NonNullable<BriefingAgentRow["verdict"]>): string {
  if (verdict === "pass") return "Pass";
  if (verdict === "review") return "Review";
  return "Stop";
}

/** Formats one `BriefingAgentRow` in S25 phrasing (`"Proposed #7"`, `"Advised"`, `"Checked #6 Pass"`). */
export function formatAgentRow(row: BriefingAgentRow): { label: string; value: string } {
  const time = formatBriefingTimestampUtc(row.at);
  switch (row.status) {
    case "proposed":
      return {
        label: row.transactionIndex !== undefined ? `Proposed #${row.transactionIndex}` : "Proposed",
        value: time,
      };
    case "advised":
      return { label: "Advised", value: time };
    case "refused-by-guard":
      return { label: "Refused by guard", value: time };
    case "error":
      return { label: "Error", value: time };
    case "checked": {
      const idx = row.transactionIndex !== undefined ? ` #${row.transactionIndex}` : "";
      const verdict = row.verdict !== undefined ? ` ${verdictLabel(row.verdict)}` : "";
      return { label: `Checked${idx}${verdict}`, value: time };
    }
  }
}
