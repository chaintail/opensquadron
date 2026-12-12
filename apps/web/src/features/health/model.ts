/**
 * S13 Health: turns the health findings (`Finding[]`, checks H1 to H7) into the preflight rows.
 *
 * Pure functions, no React, so `node --test` runs them. A check that has no finding did not run and
 * is never shown as passed: the summary counts it as a check that needs a look.
 */
import type { Finding, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { shortKey } from "@opensquadron/ui-web";
import { amountText, timeLockText, vaultName } from "../members/model.ts";
import { W } from "./words.ts";

export type CheckId = "H1" | "H2" | "H3" | "H4" | "H5" | "H6" | "H7";
export type Verdict = "pass" | "review" | "stop";

/** All seven checks are implemented. A missing result is an explicit gap. */
export const ALL: readonly CheckId[] = ["H1", "H2", "H3", "H4", "H5", "H6", "H7"];

export interface CheckRow {
  id: CheckId;
  name: string;
  verdict: Verdict;
  /** False when no finding was read for the check. */
  ran: boolean;
  evidence: string;
}

const RANK: Record<Verdict, number> = { pass: 0, review: 1, stop: 2 };

/** The check id a finding stands for: `health.H3.controlled` and `H3` both mean H3. */
export function checkIdOf(f: Finding): CheckId | null {
  const m = /(?:^|\.)H([1-7])(?:\.|$)/.exec(f.check);
  return m ? (`H${m[1]}` as CheckId) : null;
}

/** The worst finding for each check. */
export function byCheck(findings: Finding[]): Map<CheckId, Finding> {
  const out = new Map<CheckId, Finding>();
  for (const f of findings) {
    const id = checkIdOf(f);
    if (!id) continue;
    const prev = out.get(id);
    if (!prev || RANK[f.verdict] > RANK[prev.verdict]) out.set(id, f);
  }
  return out;
}

/** Independent hooks can refresh at different slots. Compare the actual inputs, not just slots. */
export function coherent(findings: Finding[], s: SquadronSnapshot, proposals: ProposalView[]): boolean {
  if (proposals.some((p) => p.multisig !== s.multisig)) return false;
  const inputs: Record<string, string> = {
    multisig: s.multisig,
    timeLockSec: String(s.timeLockSec),
    threshold: String(s.threshold),
    members: String(s.members.length),
    voters: String(s.members.filter((m) => m.vote).length),
    executors: String(s.members.filter((m) => m.execute).length),
    configAuthority: s.configAuthority ?? "none",
    spendingLimits: String(s.spendingLimits.length),
    staleTransactionIndex: s.staleTransactionIndex,
    rentCollector: s.rentCollector ?? "none",
    proposalsRead: String(proposals.length),
  };
  const limits = s.spendingLimits.map((l) => `${l.address}:${l.mint}:${l.amount}/${l.period}`).sort().join(",");
  const approved = proposals.filter((p) => p.status === "approved").map((p) => `${p.index}:${p.kind}${p.stale ? ":stale" : ""}`).sort().join(",");
  return findings.every(({ inputs: f }) =>
    Object.entries(inputs).every(([name, value]) => f[name] === undefined || f[name] === value)
    && (f.limits === undefined || list(f.limits).sort().join(",") === limits)
    && (f.approved === undefined || list(f.approved).sort().join(",") === approved));
}

const int = (s: string | undefined): number | null => (s !== undefined && /^\d+$/.test(s) ? Number(s) : null);
const list = (s: string | undefined): string[] => (s ? s.split(",").filter(Boolean) : []);

/** The approved proposals H5 counts: the ones it names, or every approved one when it names none. */
export function lingering(finding: Finding | undefined, proposals: ProposalView[] | undefined): ProposalView[] {
  if (!finding || finding.verdict === "pass" || !proposals) return [];
  const named = new Set([...list(finding.inputs.staleApproved), ...list(finding.inputs.lingering)]);
  const approved = proposals.filter((p) => p.status === "approved" && !(p.stale && p.kind === "config"));
  return named.size > 0 ? approved.filter((p) => named.has(p.index)) : approved;
}

function evidenceFor(id: CheckId, f: Finding, snapshot: SquadronSnapshot | undefined, proposals: ProposalView[] | undefined): string {
  const pass = f.verdict === "pass";
  switch (id) {
    case "H1": {
      if (!pass) return W.h1Fail;
      const sec = int(f.inputs.timeLockSec) ?? snapshot?.timeLockSec ?? null;
      return sec === null ? f.title : W.h1Pass(timeLockText(sec));
    }
    case "H2": {
      const t = int(f.inputs.threshold) ?? snapshot?.threshold ?? null;
      const n = int(f.inputs.voters) ?? (snapshot ? snapshot.members.filter((m) => m.vote).length : null);
      if (t === null || n === null) return f.title;
      if (pass) return W.h2Pass(t, n);
      if (t === 1) {
        const solo = f.inputs.soloKey || snapshot?.members.some((m) => m.vote && m.execute);
        return solo ? W.h2Alone(t, n) : `${t} of ${n} lets one voter approve alone.`;
      }
      if (f.inputs.soleExecutor) return "Only one member can execute an approved proposal.";
      if (f.inputs.executors === "0") return "No member can execute an approved proposal.";
      return f.title;
    }
    case "H3":
      return pass ? W.h3Pass : W.h3Fail;
    case "H4": {
      if (pass) return W.h4Pass;
      if (f.inputs.membersOutsideMultisig) return "A key outside the multisig can spend without a vote.";
      if (f.inputs.anyRecipient) return "A key can pay any address without a vote or time lock.";
      const limits = snapshot?.spendingLimits;
      if (!limits || limits.length === 0) return f.title;
      const only = limits[0]!;
      return limits.length === 1 ? W.h4One(amountText(only.mint, only.amount), W.per[only.period]) : W.h4Many(limits.length);
    }
    case "H5": {
      if (pass) return W.h5Pass;
      if (f.inputs.staleApproved) return "An approved proposal survived a settings change. Review it before execution.";
      const n = lingering(f, proposals).length;
      return n > 0 ? W.h5Fail(n) : f.title;
    }
    case "H6":
      if (f.inputs.signatureHits) return "An approval used a durable nonce and could have been signed in advance.";
      if (f.inputs.innerNonceProposals) return "A proposal can create, change or withdraw from a nonce account.";
      if (f.inputs.nonceAccounts) return "A member controls a nonce account and can sign in advance.";
      if (f.inputs.undecodableInner) return "Some proposal instructions could not be checked for nonce use.";
      if (pass) return W.h6Pass;
      return f.inputs.notRun ? W.notRunParts(list(f.inputs.notRun)) : W.h6Fail;
    case "H7": {
      if (!pass) return W.h7Fail;
      const collector = snapshot?.rentCollector ?? null;
      const where = collector ? (vaultName(snapshot!, collector) ?? shortKey(collector)) : null;
      return where ? W.h7Pass(where) : f.title;
    }
  }
}

export function checkRows(findings: Finding[], snapshot: SquadronSnapshot | undefined, proposals: ProposalView[] | undefined): CheckRow[] {
  const found = byCheck(findings);
  return ALL.map((id) => {
    const f = found.get(id);
    if (!f) return { id, name: W.names[id], verdict: "review", ran: false, evidence: W.notRun };
    const incomplete = !!(f.inputs.notRun || (id === "H6" && f.inputs.undecodableInner));
    const verdict = incomplete && f.verdict === "pass" ? "review" : f.verdict;
    return { id, name: W.names[id], verdict, ran: !incomplete, evidence: evidenceFor(id, { ...f, verdict }, snapshot, proposals) };
  });
}

export interface Summary {
  tone: Verdict;
  text: string;
}

/** Stop first, then look; a check that did not run counts as one to look at. Never "pass" on a gap. */
export function summary(rows: CheckRow[]): Summary {
  const stops = rows.filter((r) => r.verdict === "stop").length;
  if (stops > 0) return { tone: "stop", text: W.summaryStop(stops) };
  const reviews = rows.filter((r) => r.ran && r.verdict === "review").length;
  if (reviews > 0) return { tone: "review", text: W.summaryLook(reviews) };
  const gaps = rows.filter((r) => !r.ran).length;
  if (gaps) return { tone: "review", text: gaps === 1 ? "1 check incomplete" : `${gaps} checks incomplete` };
  return rows.length ? { tone: "pass", text: W.summaryPass(rows.length) } : { tone: "review", text: "Checks unavailable" };
}

export const VERDICT_WORD: Record<Verdict, string> = { pass: W.pass, review: W.look, stop: W.stop };
