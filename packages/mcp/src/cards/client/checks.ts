/**
 * Findings as check rows (README "Check row"): glyph, a short title, and the one number that decided it.
 * The titles and number words follow the table "Checks and words" of S18; a check this table does not know
 * keeps the title the intelligence package gave it and shows no number.
 */
import type { Finding, FindingVerdict } from "@opensquadron/contracts";
import { NBSP, absExact, compareExact, decimalParts, div100, isExact, isNegative } from "./exact.ts";
import { age } from "./time.ts";

export interface CheckRow {
  check: string;
  verdict: FindingVerdict;
  title: string;
  /** The deciding number in words, "1.9% under market"; absent when the check has none. */
  number?: string;
}

const RANK: Record<FindingVerdict, number> = { pass: 0, review: 1, stop: 2 };

/** Worst first, each verdict keeping the order it came in. */
export function worstFirst<T extends Pick<Finding, "verdict">>(findings: readonly T[]): T[] {
  return findings.map((f, i) => ({ f, i })).sort((a, b) => RANK[b.f.verdict] - RANK[a.f.verdict] || a.i - b.i).map((x) => x.f);
}

/** A gap in percent: one decimal from 1%, two decimals below it. Rounded away from zero, so a gap is never understated. */
function gapPct(value: string): string | undefined {
  if (!isExact(value)) return undefined;
  const v = absExact(value);
  const p = decimalParts(v, compareExact(v, "1") >= 0 ? 1 : 2, "awayFromZero");
  const fraction = p.fraction.replace(/0+$/, "");
  return `${p.whole}${fraction ? `.${fraction}` : ""}%`;
}

function bpsPct(value: string | undefined): string | undefined {
  if (value === undefined || !isExact(value)) return undefined;
  const p = decimalParts(div100(value), 2, "awayFromZero");
  return `${p.whole}.${p.fraction}%`;
}

function shareWords(value: string | undefined): string | undefined {
  if (value === undefined || !isExact(value)) return undefined;
  const p = decimalParts(value, 0, "halfEven");
  return `${p.whole}%`;
}

function oldestAge(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const ages = JSON.parse(raw) as unknown;
    if (!Array.isArray(ages) || ages.length === 0) return undefined;
    const worst = Math.max(...ages.filter((a): a is number => typeof a === "number"));
    return Number.isFinite(worst) ? age(worst) : undefined;
  } catch {
    return undefined;
  }
}

export function checkRow(f: Finding): CheckRow {
  const i = f.inputs;
  const row = (title: string, number?: string): CheckRow => ({ check: f.check, verdict: f.verdict, title, ...(number === undefined ? {} : { number }) });
  switch (f.check) {
    case "market.swapMinimum": {
      const under = i.underReferencePct;
      const gap = under === undefined ? undefined : gapPct(under);
      if (gap === undefined) return row("Minimum received");
      if (under !== undefined && compareExact(absExact(under), "0") === 0) return row("Minimum received", "At market");
      return row("Minimum received", `${gap} ${under !== undefined && isNegative(under) ? "above" : "under"} market`);
    }
    case "market.perpLimit": {
      const gap = i.adversePct === undefined ? undefined : gapPct(i.adversePct);
      return row("Limit price", gap === undefined ? undefined : `${gap} from market`);
    }
    case "market.poolDepth": {
      const share = i.tradeSharePct === undefined ? undefined : gapPct(i.tradeSharePct);
      return row("Pool depth", share === undefined ? undefined : `Trade ${share} of pool`);
    }
    case "market.providerSpread": {
      const gap = bpsPct(i.widestBps);
      return row("Price sources", gap === undefined ? undefined : `${gap} apart`);
    }
    case "recipient.novelty":
      return row("Recipient", f.verdict === "pass" ? "Paid before" : "New recipient");
    case "program.unknown":
      return row("Programs", f.verdict === "pass" ? "All known" : "Unknown program");
    case "authority.change":
      return row("Control", f.verdict === "stop" ? "Authority change" : f.verdict === "review" ? "Settings change" : "No change");
    case "treasury.share": {
      const share = shareWords(i.sharePct);
      return row("Share of treasury", share === undefined ? undefined : `${share} of NAV`);
    }
    case "payment.duplicate":
      return row("Repeat payment", f.verdict === "pass" ? "No repeat" : "Repeat");
    case "data.stale": {
      if (f.verdict === "pass") {
        const max = i.maxAgeMs !== undefined && /^[0-9]+$/.test(i.maxAgeMs) ? Math.floor(Number(i.maxAgeMs) / 1000) : undefined;
        return row("Data age", max === undefined ? undefined : `All under${NBSP}${max}${NBSP}s`);
      }
      const worst = oldestAge(i.agesMs);
      return row("Data age", worst === undefined ? undefined : `${worst} old`);
    }
    case "simulation.verdict": {
      if (f.verdict === "pass") return row("Simulation", i.requiredScope === "execute" ? "Execute check passed" : "Simulated as vault");
      return row("Simulation", f.verdict === "stop" && /contradict/i.test(f.title) ? "Contradicted" : "Not simulated");
    }
    case "agent.configProposal":
      if (f.verdict === "review" || (f.verdict === "stop" && i.creatorKind === "unknown")) return row("Proposer role unknown");
      return row("Agent settings change", f.verdict === "pass" ? "No" : "Agent wants a settings change");
    case "endpoint.mismatch":
      return row("Endpoints", f.verdict === "pass" ? "Match" : "Disagree");
    default:
      return row(f.title);
  }
}

/** The finding that decided the verdict: the first of the worst non-pass ones; none when all pass. */
export function decidingFinding(findings: readonly Finding[]): Finding | undefined {
  const first = worstFirst(findings)[0];
  return first && first.verdict !== "pass" ? first : undefined;
}

/**
 * "1.9% under market" for the deciding finding; when every check passed, the number of the market check if there is one
 * ("0.1% under market"); otherwise "11 of 12 passed".
 */
export function verdictNumber(findings: readonly Finding[]): string {
  const d = decidingFinding(findings);
  if (d) {
    const r = checkRow(d);
    return r.number ?? r.title;
  }
  const market = findings.find((f) => f.check.startsWith("market."));
  const shown = market ? checkRow(market).number : undefined;
  if (shown !== undefined) return shown;
  const passed = findings.filter((f) => f.verdict === "pass").length;
  return `${passed} of ${findings.length} passed`;
}
