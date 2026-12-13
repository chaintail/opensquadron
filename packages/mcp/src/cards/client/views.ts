/**
 * The four cards as node trees: C1 treasury, C2 proposal, C3 risk, C4 draft. Each is a pure function of the
 * tool's structured content, the clock and the wording table, so every word and number is tested without a
 * browser. `app.ts` mounts the trees and wires the actions.
 *
 * The spec for each card is `docs/design/screens/cut23/C<n>-*.md`; test ids follow it.
 */
import type { CardData, DraftCard, ProposalCard, RiskCard, TreasuryCard } from "@opensquadron/contracts/agentic";
import type { AllocationLine, Attribution, HedgePoint } from "@opensquadron/contracts/agentic";
import type { DecodedAction, Finding, FindingVerdict, RiskCode, RiskFlag, WordingTable } from "@opensquadron/contracts";
import { cls, h } from "./vnode.ts";
import type { Child, VNode } from "./vnode.ts";
import { glyph, verdictGlyph } from "./glyphs.ts";
import { NBSP, absExact, compareExact, decimalParts, isNegative, keepUnits, percent, sumExact, usd, usdParts } from "./exact.ts";
import { age, clock, countdown, shortKey } from "./time.ts";
import { describeAction, shortenKeys } from "./words.ts";
import { isSupportingAction, paymentSummary, paymentUnit } from "../../tools/payments.ts";
import type { PaymentSummary } from "../../tools/payments.ts";
import { breachCount, pillText, ruleView } from "./rules.ts";
import type { RuleView } from "./rules.ts";
import { checkRow, verdictNumber, worstFirst } from "./checks.ts";

export interface CardEnv {
  /** Milliseconds since the epoch, from the host's clock. */
  now: number;
  timeZone?: string;
  wording: WordingTable;
  paths: {
    /** The four darts of the mark, as path data from the mark tokens. */
    mark: string[];
    /** The signer dart, as path data (a 12 by 15 cell). */
    dart: string;
  };
}

/** What the person has done in a draft card; the tool result alone never holds it. */
export interface DraftUi {
  ack: boolean;
  phase: "idle" | "holding" | "submitting" | "done" | "failed";
  /** Hold progress 0 to 1, drawn while `phase` is "holding". */
  hold: number;
  /** The proposal result after "done": its index and its link. */
  result?: { index?: string; link: string };
  /** Why a submit failed. */
  reason?: string;
  /** The server found no active agent member: the link that opens the draft in the web app. */
  walletLink?: string;
}
export const DRAFT_IDLE: DraftUi = { ack: false, phase: "idle", hold: 0 };

/** Rows of a list shown before "+N more". */
export const LINES_SHOWN = 6;
const ALLOCATION_SHOWN = 5;
const FINDINGS_SHOWN = 3;
const EXPOSURE_SHOWN = 4;
const PATTERNS = ["solid", "hatch", "cross", "dots", "lines", "open"];

/**
 * The Coingecko attribution line and link of the listing (`docs/listings/coingecko-attribution.md`, section 3).
 * C1 and C3 carry theirs in the tool result; C2 and C4 have no such field, so they use this one when a finding
 * reads a Coingecko price. A test holds it to the listing.
 */
export const COINGECKO_ATTRIBUTION: Attribution = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" };

// ---- links ----

/** A link a card may open: https, or http on the local machine. Anything else (javascript:, data:) is refused. */
export function safeHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return undefined;
    if (u.protocol === "https:") return u.href;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return u.href;
  } catch {
    return undefined;
  }
  return undefined;
}

function link(testid: string, label: string, href: string | undefined, attrs: Record<string, string> = {}): VNode {
  const safe = safeHref(href);
  return h("a", { class: "act type-button-small", "data-testid": testid, "data-action": "open", ...(safe ? { href: safe, target: "_blank", rel: "noopener noreferrer", "data-href": safe } : { "aria-disabled": "true" }), ...attrs }, h("span", null, label), glyph("out", true));
}

function followUp(testid: string, label: string, prompt: string): VNode {
  return h("button", { type: "button", class: "act type-button-small", "data-testid": testid, "data-action": "followup", "data-prompt": prompt }, h("span", null, label));
}

function attribution(a: Attribution | undefined, testid: string): VNode | null {
  if (!a) return null;
  const safe = safeHref(a.url);
  return h("a", { class: "attr type-caption", "data-testid": testid, ...(safe ? { href: safe, target: "_blank", rel: "noopener noreferrer", "data-href": safe } : {}) }, h("span", null, a.text), glyph("out", true));
}

// ---- shared parts ----

function mark(env: CardEnv): VNode {
  return h("svg:svg", { class: "mark", viewBox: "0 0 64 64", "aria-hidden": "true", focusable: "false" }, ...env.paths.mark.map((d) => h("svg:path", { d, fill: "currentColor" })));
}

/** The oldest of some observation times, as the age shown beside the clock. */
function oldest(...times: (number | undefined)[]): number {
  const known = times.filter((t): t is number => typeof t === "number");
  return Math.min(...known);
}

function head(env: CardEnv, squad: VNode | string, observedAt: number, oldestAt: number): VNode {
  return h(
    "div",
    { class: "head" },
    mark(env),
    h("span", { class: "brand type-label" }, "OpenSquadron"),
    h("span", { class: "squad type-caption", "data-testid": "head-squad" }, squad),
    h("span", { class: "when type-mono-small", "data-testid": "head-time" }, h("span", null, clock(observedAt, env.now, env.timeZone)), h("span", { class: "when-age" }, age(env.now - oldestAt))),
  );
}

function squadName(name: string | undefined, multisig: string): string {
  return name && name.length > 0 ? name : shortKey(multisig);
}

function foot(...items: Child[]): VNode | null {
  const kept = items.filter(Boolean);
  return kept.length === 0 ? null : h("div", { class: "foot" }, ...kept);
}

function chip(verdict: FindingVerdict): VNode {
  const word = verdict === "pass" ? "Pass" : verdict === "review" ? "Review" : "Stop";
  return h("span", { class: `chip chip-${verdict} type-tag`, "data-verdict": verdict }, verdictGlyph(verdict), h("span", null, word));
}

function checkRowView(f: Finding, testid: string): VNode {
  const r = checkRow(f);
  return h(
    "li",
    { class: `check check-${r.verdict}`, "data-testid": testid, "data-verdict": r.verdict },
    h("span", { class: "check-mark" }, verdictGlyph(r.verdict)),
    h("span", { class: "check-title type-label" }, r.title),
    r.number === undefined ? null : h("span", { class: "check-num type-body" }, keepUnits(r.number)),
  );
}

function section(label: string | null, ...children: Child[]): VNode {
  return h("section", { class: "block" }, label === null ? null : h("h2", { class: "placard type-placard" }, label), ...children);
}

/** One line per decoded entry for non-payment proposals and ordinary single sends. */
export function actionLines(actions: readonly DecodedAction[], wording: WordingTable): string[] {
  const out: string[] = [];
  for (const a of actions) {
    const lines = describeAction(a, wording).lines;
    if (a.kind === "transfer" && a.asset.mint !== "SOL") {
      out.push(shortenKeys(lines[0]!), "From token account " + shortKey(a.from), "To token account " + shortKey(a.to));
    } else out.push(...lines.map(shortenKeys));
  }
  return out;
}

export function actionTitle(actions: readonly DecodedAction[], wording: WordingTable, summary = paymentSummary(actions)): string {
  if (summary?.heading) return summary.heading;
  const main = actions.filter(a => !isSupportingAction(a));
  const first = main[0] ?? actions[0];
  if (!first) return "";
  const title = shortenKeys(describeAction(first, wording).title);
  return main.length > 1 ? title + " and " + (main.length - 1) + (main.length === 2 ? " other action" : " other actions") : title;
}

type PaymentRole = "decodedAccounts" | "addresses" | "requested";

/** Keep each transfer visible, with complete account and mint keys one disclosure away. */
function paymentBlock(actions: readonly DecodedAction[], summary: PaymentSummary, wording: WordingTable, testid: string,
  role: PaymentRole = "decodedAccounts"): VNode {
  const { total, transfers, notes } = summary;
  if (role === "decodedAccounts" && !summary.heading && actions.length === 1 && total && !total.unit.startsWith("mint ")) {
    return linesBlock(actionLines(actions, wording), testid);
  }
  const rows = transfers.map(a => {
    const token = a.asset.mint !== "SOL";
    const requested = token && role === "requested";
    const name = !token || requested ? "" : role === "decodedAccounts" ? "token account " : "address ";
    const unit = paymentUnit(a.asset);
    const amount = keepUnits(a.amount + " " + shortenKeys(unit));
    return h("li", null, h("details", { class: "payment" },
      h("summary", { class: "type-body" },
        h("span", { class: "type-label" }, amount),
        h("span", { class: "payment-to type-caption" }, " to " + name + shortKey(a.to))),
      h("div", { class: "payment-keys type-mono-small" },
        h("div", null, (requested ? "From vault " : "From " + name) + a.from),
        h("div", null, (requested ? "Requested recipient " : "To " + name) + a.to),
        token ? h("div", null, "Mint " + a.asset.mint) : null,
        h("div", null, "Decimals " + a.asset.decimals)),
      requested ? h("div", { class: "type-caption" }, "Use a wallet or vault address. OpenSquadron checks it before signing.") : null));
  });
  const supporting = actions.filter(isSupportingAction);
  const other = actions.filter(a => a.kind !== "transfer" && !isSupportingAction(a));
  const describeOther = (action: DecodedAction) => {
    const d = describeAction(action, wording);
    return h("div", { class: "payment-other type-body" }, h("div", { class: "type-label" }, shortenKeys(d.title)),
      ...d.lines.map(line => h("div", null, shortenKeys(line))));
  };
  return h("div", { class: "payments", "data-testid": testid },
    total && transfers.length > 1 ? h("div", { class: "payment-total", "data-testid": testid + "-total" },
      h("span", { class: "type-caption" }, "Transfer total"),
      h("span", { class: "type-figure" }, keepUnits(total.amount + " " + shortenKeys(total.unit)))) : null,
    ...notes.map(note => h("div", { class: "type-caption" }, note)),
    h("ol", { class: "payment-list" }, ...rows),
    ...other.map(describeOther),
    supporting.length ? h("details", { class: "payment supporting" },
      h("summary", { class: "type-caption" }, "Setup and notes (" + supporting.length + ")"),
      ...supporting.map(describeOther)) : null);
}

function linesBlock(lines: readonly string[], testid: string): VNode {
  const shown = lines.slice(0, LINES_SHOWN);
  const more = lines.length - shown.length;
  return h(
    "ul",
    { class: "lines", "data-testid": testid },
    ...shown.map((l) => h("li", { class: "line type-body" }, l)),
    more > 0 ? h("li", { class: "line line-more type-caption" }, `+${more} more`) : null,
  );
}

export const FLAG_TITLES: Record<RiskCode, string> = {
  VAULT_TAKEOVER: "Vault ownership changes",
  AUTHORITY_CHANGE: "Account authority changes",
  TOKEN_DELEGATE_OR_CLOSE: "Token delegate or close",
  AGENT_CONFIG_PROPOSAL: "Agent proposes a settings change",
  ORPHANED_SPENDING_LIMIT: "Spending limit left without members",
  PRICE_TOLERANCE_EXCEEDED: "Price outside tolerance",
  PROVIDER_SPREAD_HIGH: "Price sources disagree",
  DATA_STALE: "Price data is old",
  UNKNOWN_PROGRAM: "Unknown program",
  NEW_RECIPIENT: "New recipient",
  DUPLICATE_PAYMENT: "Same payment as before",
  TREASURY_SHARE_HIGH: "Large share of the treasury",
  SIMULATION_FAILED: "Simulation failed",
  SIMULATION_CONTRADICTED: "Simulation contradicts the proposal",
  ENDPOINT_MISMATCH: "Endpoints disagree",
  STALES_PENDING_PROPOSALS: "Makes open proposals stale",
  POLICY_BREACH: "Breaks a policy rule",
  TOKEN_SECURITY: "Token security warning",
  PRICE_BAND_PASSED: "Price limit passed",
  NONCE_USE: "Uses a durable nonce",
  HEALTH: "Squadron health",
};


function flagsBlock(flags: readonly RiskFlag[], recorded = false): VNode | null {
  if (flags.length === 0) return null;
  return h(
    "ul",
    { class: "flags", "data-testid": "c2-flags" },
    ...flags.map((f) =>
      h("li", { class: `flag flag-${f.severity === "danger" ? "stop" : "review"}`, "data-testid": `c2-flag-${f.code}` }, verdictGlyph(f.severity === "danger" ? "stop" : "review"),
        h("span", { class: "type-label" }, recorded && f.code === "AGENT_CONFIG_PROPOSAL" ? "Proposer role unknown" : FLAG_TITLES[f.code] ?? f.code)),
    ),
  );
}

function findingsBlock(findings: readonly Finding[], testid: string, rowId: (f: Finding) => string): VNode {
  const bad = worstFirst(findings).filter((f) => f.verdict !== "pass").slice(0, FINDINGS_SHOWN);
  return bad.length === 0
    ? h("div", { class: "allpass", "data-testid": testid }, verdictGlyph("pass"), h("span", { class: "type-label" }, "All checks pass"))
    : h("ul", { class: "checks", "data-testid": testid }, ...bad.map((f) => checkRowView(f, rowId(f))));
}

// ---- C1 treasury ----

export interface AllocationRow {
  asset: string;
  valueUsd: string;
  sharePct: string;
  other: boolean;
}

/** The top 5 assets by value; the rest summed as "Other" with their exact total. */
export function allocationRows(lines: readonly AllocationLine[]): AllocationRow[] {
  const sorted = lines.map((l, i) => ({ l, i })).sort((a, b) => -compareExact(a.l.valueUsd, b.l.valueUsd) || a.i - b.i).map((x) => x.l);
  const top = sorted.slice(0, ALLOCATION_SHOWN).map((l) => ({ asset: l.asset, valueUsd: l.valueUsd, sharePct: l.sharePct, other: false }));
  const rest = sorted.slice(ALLOCATION_SHOWN);
  if (rest.length === 0) return top;
  return [...top, { asset: "Other", valueUsd: sumExact(rest.map((l) => l.valueUsd)), sharePct: sumExact(rest.map((l) => l.sharePct)), other: true }];
}

function barWidth(sharePct: string): string {
  if (isNegative(sharePct)) return "0%";
  return compareExact(sharePct, "100") > 0 ? "100%" : `${sharePct}%`;
}

function metric(testid: string, label: string, value: string, unit?: string): VNode {
  return h("div", { class: "metric", "data-testid": testid }, h("span", { class: "metric-label type-caption" }, label), h("span", { class: "metric-value type-figure" }, h("span", null, value), unit ? h("span", { class: "metric-unit type-caption" }, unit) : null));
}

function months(value: string): string {
  const p = decimalParts(value, 1, "floor");
  return `${p.whole}.${p.fraction}`;
}

export function treasuryView(d: TreasuryCard, env: CardEnv): VNode {
  const nav = usdParts(d.navUsd, "halfEven");
  const rows = allocationRows(d.allocation);
  const breaches = d.breaches.map((e) => ruleView(e));
  return h(
    "article",
    { class: "card card-treasury", "data-testid": "c1", "data-card": "treasury" },
    head(env, squadName(d.name, d.multisig), d.observedAt, d.observedAt),
    h(
      "div",
      { class: "cols" },
      h(
        "div",
        { class: "col col-a" },
        h("div", { class: "nav", "data-testid": "c1-nav" }, h("span", { class: "placard type-placard" }, "NAV"), h("span", { class: "nav-value type-display", "data-fit": "narrow" }, h("span", { class: "nav-whole" }, `${nav.sign}${nav.symbol}${nav.whole}`), h("span", { class: "nav-cents" }, nav.cents))),
        h(
          "div",
          { class: "metrics", "data-fit": "metrics" },
          metric("c1-reserves", "Reserves", usd(d.liquidReservesUsd, "halfEven")),
          d.runwayMonths !== undefined && d.monthlySpendUsd !== undefined ? metric("c1-runway", "Runway", months(d.runwayMonths), `${NBSP}months`) : metric("c1-runway", "Runway", "Set spend"),
          metric("c1-pending", "Pending", String(d.pendingCount), `${NBSP}proposals`),
        ),
        h(
          "div",
          { class: "breaches", "data-testid": "c1-breaches", "data-fit": "pills" },
          ...(breaches.length === 0
            ? [h("span", { class: "pill pill-pass type-tag" }, verdictGlyph("pass"), h("span", null, "All rules hold"))]
            : breaches.map((b) => h("span", { class: "pill pill-stop type-tag", "data-testid": `c1-breach-${b.rule}` }, verdictGlyph("stop"), h("span", null, keepUnits(pillText(b)))))),
        ),
      ),
      h(
        "div",
        { class: "col col-b" },
        h(
          "div",
          { class: "alloc", "data-testid": "c1-allocation" },
          h("h2", { class: "placard type-placard" }, "Allocation"),
          ...rows.map((r, i) =>
            h(
              "div",
              { class: "arow", "data-testid": r.other ? "c1-asset-Other" : `c1-asset-${r.asset}` },
              h("span", { class: "arow-sym type-label" }, r.asset),
              h("span", { class: "bar", role: "img", "aria-label": `${r.asset} ${percent(r.sharePct, 1, "halfEven")}` }, h("i", { class: `fill p-${PATTERNS[i % PATTERNS.length]}`, style: `width:${barWidth(r.sharePct)}` })),
              h("span", { class: "arow-share type-mono-small" }, percent(r.sharePct, 1, "halfEven")),
              h("span", { class: "arow-value type-mono-small" }, usd(r.valueUsd, "halfEven")),
            ),
          ),
        ),
      ),
    ),
    foot(attribution(d.attribution, "c1-attribution"), link("c1-open", "Open in app", d.link)),
  );
}

// ---- C2 proposal ----

export function kindWord(d: Pick<ProposalCard, "proposalKind" | "actions">): string {
  if (d.proposalKind === "config") return "Settings change";
  if (d.proposalKind === "batch") return "Batch";
  const meaningful = d.actions.filter(a => !isSupportingAction(a));
  if (meaningful.length > 1) return meaningful.every(a => a.kind === "transfer") ? "Payments" : "Multiple actions";
  const main = meaningful[0] ?? d.actions[0];
  switch (main?.kind) {
    case "transfer":
      return "Send";
    case "swap":
      return "Swap";
    case "perp.close":
      return "Close";
    case "perp.open":
    case "perp.collateral":
    case "perp.account":
      return "Hedge";
    case "config":
      return "Settings change";
    default:
      return "Action";
  }
}

/** The strip edge by state (S09): flagged red, approved green, executed and finished dashed, waiting neutral. */
export function stripEdge(d: Pick<ProposalCard, "status" | "verdict">): "stop" | "pass" | "done" | "off" | "wait" {
  if (d.status === "executed") return "done";
  if (d.status === "rejected" || d.status === "cancelled") return "off";
  if (d.verdict === "stop") return "stop";
  if (d.status === "approved") return "pass";
  return "wait";
}

export function statusWord(d: Pick<ProposalCard, "status" | "executableAt">, env: CardEnv): string {
  switch (d.status) {
    case "active":
      return "Voting";
    case "approved":
      return d.executableAt !== undefined && d.executableAt > env.now ? `Unlocks ${clock(d.executableAt, env.now, env.timeZone)}` : "Approved";
    case "executed":
      return "Executed";
    case "rejected":
      return "Rejected";
    case "cancelled":
      return "Cancelled";
    default:
      return "Draft";
  }
}

export interface FormationDart {
  x: number;
  state: "approved" | "rejected" | "open";
}

/** Darts in a row, a gate line after the threshold-th one: cell 12, gap 4, gate gap 7 (the signer glyph's sizes). */
export function formationLayout(approved: number, rejected: number, threshold: number): { darts: FormationDart[]; gateX: number; width: number } {
  const n = Math.max(threshold, approved + rejected, 1);
  const darts: FormationDart[] = [];
  for (let i = 0; i < n; i++) {
    const state = i < approved ? "approved" : i < approved + rejected ? "rejected" : "open";
    darts.push({ x: i * 16 + (i >= threshold ? 3 : 0), state });
  }
  const gateX = threshold * 16 - 0.5;
  const width = n * 16 - 4 + (n > threshold ? 3 : threshold === n ? 3 : 0);
  return { darts, gateX, width };
}

function formationView(d: ProposalCard, env: CardEnv): VNode {
  const f = formationLayout(d.approvals.approved, d.approvals.rejected, d.approvals.threshold);
  const met = d.approvals.approved >= d.approvals.threshold;
  return h(
    "svg:svg",
    { class: `formation${met ? " formation-met" : ""}`, viewBox: `0 0 ${f.width} 15`, width: String(f.width), height: "15", role: "img", "aria-label": `${d.approvals.approved} of ${d.approvals.threshold} approvals` },
    ...f.darts.map((x) => h("svg:path", { class: `dart dart-${x.state}`, d: env.paths.dart, transform: `translate(${x.x} 0)` })),
    h("svg:path", { class: "gate", d: `M${f.gateX} 0V15` }),
  );
}

/** Keep all recorded terms in order, including full addresses. An older
 * before/after projection cannot supply a historical baseline. */
function settingsRecord(d: ProposalCard, wording: WordingTable): VNode {
  const terms = d.actions.flatMap((a, i) => {
    const description = describeAction(a, wording);
    const lines = a.kind === "config" && a.before === "" ? description.lines : [];
    return [
      ...(d.actions.length > 1 ? [`${i + 1}. ${description.title}`] : []),
      ...(lines.length ? lines : ["Original details unavailable"]),
    ];
  });
  if (!terms.length) terms.push("Original details unavailable");
  return h("div", { class: "payments", "data-testid": "c2-actions" },
    ...terms.map(line => h("div", { class: "type-body" }, shortenKeys(line))),
    h("details", { class: "payment", "data-testid": "c2-original" },
      h("summary", { class: "type-caption" }, "Proposer and full details"),
      h("div", { class: "payment-keys type-mono-small" },
        h("div", null, "Proposer " + d.creator),
        ...terms.map(line => h("div", null, line)))));
}

export function proposalView(d: ProposalCard, env: CardEnv): VNode {
  const verdict = d.verdict;
  const payments = paymentSummary(d.actions);
  const sourceTimes = d.findings.flatMap((f) => f.sources.map((s) => s.observedAt));
  const title = actionTitle(d.actions, env.wording, payments) || kindWord(d);
  const edge = stripEdge(d);
  const finished = d.status === "executed" || d.status === "rejected" || d.status === "cancelled";
  // Cards have no stale bit. The decoder's empty baseline and the service's
  // explicit finding both mark a settings record that cannot execute.
  const recorded = d.proposalKind === "config" && (finished ||
    d.actions.some(a => a.kind === "config" && a.before === "") ||
    d.findings.some(f => f.check === "proposal.stale" && f.inputs.obsoleteConfig === "true"));
  const findings = recorded ? d.findings.map(f => f.check === "agent.configProposal" && f.verdict !== "pass"
    ? { ...f, inputs: { ...f.inputs, creatorKind: "unknown" } } : f) : d.findings;
  const coingecko = d.findings.some((f) => f.sources.some((s) => s.source === "coingecko"));
  const flagged = d.flags.filter((f) => f.severity !== "info");
  return h(
    "article",
    { class: "card card-proposal", "data-testid": "c2", "data-card": "proposal", "data-edge": edge },
    head(env, squadName(undefined, d.multisig), d.observedAt, oldest(d.observedAt, ...sourceTimes)),
    h(
      "div",
      { class: "strip" },
      h(
        "div",
        { class: "strip-head" },
        h("span", { class: "idx type-mono", "data-testid": "c2-index" }, `#${d.index}`),
        h("span", { class: "kind type-placard" }, kindWord(d)),
        d.byAgent && !recorded ? h("span", { class: "tag tag-machine type-tag" }, glyph("dartO", true), h("span", null, "Agent")) : null,
      ),
      h("h1", { class: "title type-heading", "data-testid": "c2-title" }, keepUnits(title)),
      h("div", { class: "vrow", "data-testid": "c2-verdict" }, chip(verdict), findings.length > 0 ? h("span", { class: `vnum type-figure vnum-${verdict}` }, keepUnits(verdictNumber(findings))) : null),
      h(
        "div",
        { class: "cols" },
        h("div", { class: "col col-a" }, section(null,
          recorded ? settingsRecord(d, env.wording) : payments ? paymentBlock(d.actions, payments, env.wording, "c2-actions")
            : linesBlock(actionLines(d.actions, env.wording), "c2-actions"), flagsBlock(flagged, recorded))),
        h("div", { class: "col col-b" }, section(null, findingsBlock(findings, "c2-findings", (f) => `c2-finding-${f.check}`))),
      ),
      h(
        "div",
        { class: "approvals", "data-testid": "c2-approvals" },
        recorded ? null : formationView(d, env),
        h("span", { class: "appr-count type-mono-small" }, recorded ? `${d.approvals.approved} approved, ${d.approvals.rejected} rejected` :
          d.approvals.rejected > 0 && d.status === "rejected" ? `${d.approvals.rejected} rejected` : `${d.approvals.approved} of ${d.approvals.threshold}`),
        h("span", { class: "status type-label", "data-testid": "c2-status" }, recorded && !finished
          ? d.status === "approved" ? "Approved, now obsolete" : "Obsolete" : statusWord(d, env)),
      ),
    ),
    foot(coingecko ? attribution(COINGECKO_ATTRIBUTION, "c2-attribution") : null, link("c2-open", finished || recorded ? "Open in OpenSquadron" : "Open in OpenSquadron to sign", d.link)),
  );
}

// ---- C3 risk ----

function signedUsd(value: string): string {
  return usd(value, "halfEven", "always");
}

export function exposureRows(exposure: RiskCard["exposure"]): RiskCard["exposure"] {
  return exposure
    .filter((e) => compareExact(e.grossUsd, "0") !== 0 || compareExact(e.netUsd, "0") !== 0)
    .map((e, i) => ({ e, i }))
    .sort((a, b) => -compareExact(absExact(a.e.netUsd), absExact(b.e.netUsd)) || a.i - b.i)
    .slice(0, EXPOSURE_SHOWN)
    .map((x) => x.e);
}

function widthOf(value: string, max: string): string {
  if (compareExact(max, "0") <= 0) return "0%";
  const a = absExact(value);
  // Share of the largest bar, as an exact percent string with two places.
  const [wi = "0", wf = ""] = a.split(".");
  const [mi = "0", mf = ""] = max.split(".");
  const s = Math.max(wf.length, mf.length);
  const av = BigInt(wi + wf.padEnd(s, "0"));
  const mv = BigInt(mi + mf.padEnd(s, "0"));
  const x = (av * 10000n) / mv;
  const v = x > 10000n ? 10000n : x;
  return `${v / 100n}.${(v % 100n).toString().padStart(2, "0")}%`;
}

function ruleRowView(v: RuleView): VNode {
  return h(
    "li",
    { class: `rule${v.breach ? " rule-breach" : ""}`, "data-testid": `c3-rule-${v.rule}`, "data-state": v.breach ? "breach" : "pass" },
    h("span", { class: "rule-name type-label" }, v.name, v.subject !== undefined && !v.current.startsWith(v.subject) ? h("span", { class: "rule-sub" }, ` ${v.subject}`) : null),
    h("span", { class: `rtag type-tag ${v.onChain ? "rtag-chain" : "rtag-policy"}` }, v.onChain ? "On-chain" : "Policy"),
    h("span", { class: "rule-cur type-body" }, keepUnits(v.current)),
    h("span", { class: "rule-lim type-caption" }, keepUnits(v.limit)),
    h("span", { class: "rule-state" }, verdictGlyph(v.breach ? "stop" : "pass", true), v.breach ? h("span", { class: "rule-word type-caption" }, "Breach") : null),
  );
}

function pointView(label: string, p: HedgePoint, testid: string): VNode {
  const val = (name: string, text: string): VNode => h("span", { class: "hv type-mono-small" }, h("span", { class: "hl type-caption" }, name), h("span", null, text));
  return h(
    "div",
    { class: "hpoint", "data-testid": testid },
    h("span", { class: "hlabel type-placard" }, label),
    val("Spot", usd(p.spotUsd, "halfEven")),
    val("Perp", signedUsd(p.perpUsd)),
    val("Net", usd(p.netUsd, "halfEven")),
    h("span", { class: "hpct type-caption" }, `Hedged ${percent(p.hedgePct, 0, "halfEven")}`),
  );
}

export function hedgeTitle(h0: NonNullable<RiskCard["hedge"]>): string {
  const venue = h0.venue === "jupiter" ? "Jupiter" : h0.venue === "percolator" ? "Percolator" : "Phoenix";
  const side = h0.side === "short" ? "Short" : "Long";
  return h0.op === "close" ? `Close ${h0.side} ${h0.symbol} on ${venue}` : `${side} ${h0.symbol} on ${venue}`;
}

function bandView(hedge: NonNullable<RiskCard["hedge"]>): VNode | null {
  const band = hedge.band;
  if (!band) return null;
  const inBand = hedge.after.inBand;
  return h(
    "div",
    { class: "band", "data-testid": "c3-band" },
    h(
      "span",
      { class: "band-track", role: "img", "aria-label": `Band ${band.min}% to ${band.max}%` },
      h("i", { class: "band-range", style: `left:${band.min}%;width:${band.max - band.min}%` }),
      h("i", { class: "band-before", style: `left:${barWidth(hedge.before.hedgePct)}` }),
      h("i", { class: "band-after", style: `left:${barWidth(hedge.after.hedgePct)}` }),
    ),
    h("span", { class: "band-text type-caption" }, `Band ${band.min}%${NBSP}to${NBSP}${band.max}%`, inBand === undefined ? null : verdictGlyph(inBand ? "pass" : "stop", true)),
  );
}

export function riskActionWord(d: RiskCard): "Draft hedge" | "Draft rebalance" | undefined {
  const breaches = d.evaluations.filter((e) => e.state === "breach");
  if (d.hedge === undefined && breaches.length === 0) return undefined;
  const single = breaches.length > 0 && breaches.every((e) => e.rule.startsWith("singleAsset"));
  return single ? "Draft rebalance" : "Draft hedge";
}

function riskPrompt(d: RiskCard): string {
  if (d.hedge) return `Draft a hedge: ${hedgeTitle(d.hedge)}, ${usd(d.hedge.notionalUsd, "halfEven")}`;
  const first = d.evaluations.find((e) => e.state === "breach");
  const v = first ? ruleView(first) : undefined;
  return v ? `Draft a fix for this breach: ${v.name} ${v.current}` : "Draft a hedge for this treasury";
}

export function riskView(d: RiskCard, env: CardEnv): VNode {
  const bandOf = d.hedge?.band ? { symbol: d.hedge.symbol as string, min: d.hedge.band.min, max: d.hedge.band.max } : undefined;
  const all = d.evaluations.map((e) => ruleView(e, bandOf));
  const breaches = all.filter((r) => r.breach);
  const passing = all.filter((r) => !r.breach);
  const exp = exposureRows(d.exposure);
  const maxBar = exp.reduce((m, e) => (compareExact(absExact(e.spotUsd), m) > 0 ? absExact(e.spotUsd) : compareExact(absExact(e.perpUsd), m) > 0 ? absExact(e.perpUsd) : m), "0");
  const word = riskActionWord(d);
  return h(
    "article",
    { class: "card card-risk", "data-testid": "c3", "data-card": "risk" },
    head(env, squadName(undefined, d.multisig), d.observedAt, d.observedAt),
    h(
      "div",
      { class: `summary summary-${breaches.length > 0 ? "stop" : "pass"} type-label`, "data-testid": "c3-summary" },
      verdictGlyph(breaches.length > 0 ? "stop" : "pass"),
      h("span", null, breaches.length > 0 ? breachCount(breaches.length) : "All rules hold"),
    ),
    h(
      "div",
      { class: "cols" },
      h(
        "div",
        { class: "col col-a" },
        section(null, h("ul", { class: "rules", "data-testid": "c3-rules" }, ...breaches.map(ruleRowView),
          passing.length ? h("li", { class: "rule-more", "data-testid": "c3-passing" },
            h("details", null,
              h("summary", { class: "type-label" }, passing.length + (passing.length === 1 ? " passing rule" : " passing rules")),
              h("ul", { class: "rules" }, ...passing.map(ruleRowView)))) : null)),
      ),
      h(
        "div",
        { class: "col col-b" },
        exp.length === 0
          ? null
          : section(
              null,
              h("div", { class: "ehead" }, h("h2", { class: "placard type-placard" }, "Exposure"), h("span", { class: "elegend type-caption" }, h("span", null, h("i", { class: "sw p-solid" }), "Spot"), h("span", null, h("i", { class: "sw p-hatch" }), "Perp"))),
              h(
                "div",
                { class: "exposure", "data-testid": "c3-exposure" },
                ...exp.map((e) =>
                  h(
                    "div",
                    { class: "erow", "data-testid": `c3-exposure-${e.asset}` },
                    h("span", { class: "erow-sym type-label" }, e.asset),
                    h("span", { class: "ebars", "aria-hidden": "true" }, h("i", { class: "ebar p-solid", style: `width:${widthOf(e.spotUsd, maxBar)}` }), h("i", { class: "ebar p-hatch", style: `width:${widthOf(e.perpUsd, maxBar)}` })),
                    h("span", { class: "erow-net type-mono-small" }, usd(e.netUsd, "halfEven")),
                    h("span", { class: "erow-share type-mono-small" }, `${percent(absExact(e.navSharePct), 0, "halfEven")} of NAV`),
                  ),
                ),
              ),
            ),
        d.hedge
          ? h(
              "details",
              { class: "hedge", "data-testid": "c3-hedge" },
              h("summary", { class: "type-label" },
                h("span", { class: "placard type-placard" }, "Preview "),
                h("span", { class: "htitle" }, hedgeTitle(d.hedge)),
                h("span", { class: "hmeta type-body" },
                  h("span", null, "Notional ", h("b", null, usd(d.hedge.notionalUsd, "halfEven"))),
                  h("span", null, "Fee ", h("b", null, usd(d.hedge.feeUsd, "halfEven"))))),
              h("div", { class: "hpoints" }, h("div", { class: "hhead type-caption", "aria-hidden": "true" }, h("span", null), h("span", null, "Spot"), h("span", null, "Perp"), h("span", null, "Net"), h("span", null)), pointView("Before", d.hedge.before, "c3-hedge-before"), pointView("After", d.hedge.after, "c3-hedge-after")),
              bandView(d.hedge),
            )
          : null,
      ),
    ),
    foot(attribution(d.attribution, "c3-attribution"), word ? followUp("c3-draft", word, riskPrompt(d)) : null),
  );
}

// ---- C4 draft ----

export function draftKindWord(tool: DraftCard["request"]["tool"]): string {
  return tool === "draft_transfer" ? "Send" : tool === "draft_swap" ? "Swap" : "Hedge";
}

export function simulationTag(d: Pick<DraftCard, "simulation">): { id: "simulated" | "none" | "contradicted"; text: string; tone: "pass" | "review" | "stop" } {
  const s = d.simulation;
  if (s?.verdict === "contradicted") return { id: "contradicted", text: "Contradicted", tone: "stop" };
  if (s?.verdict === "confirmed" && s.scope === "innerAsVault" && !s.reason && !s.error) return { id: "simulated", text: "Simulated as vault", tone: "pass" };
  return { id: "none", text: "Not simulated", tone: "review" };
}

/** Time left on a draft, "4:32"; below zero it is over. */
export function draftExpiry(d: Pick<DraftCard, "expiresAt">, env: Pick<CardEnv, "now">): { over: boolean; text: string } {
  const left = d.expiresAt - env.now;
  return left <= 0 ? { over: true, text: "Draft expired" } : { over: false, text: `Expires in ${countdown(left)}` };
}

/** What the submit block shows, from the draft and the clock. */
export function submitMode(d: DraftCard, env: Pick<CardEnv, "now">): "hold" | "wallet" | "contradicted" | "expired" {
  if (simulationTag(d).id === "contradicted") return "contradicted";
  if (draftExpiry(d, env).over) return "expired";
  if (d.submitWith === "wallet") return "wallet";
  return "hold";
}

export function holdLabel(d: DraftCard, ui: DraftUi): string {
  if (ui.phase === "submitting") return "Submitting";
  if (ui.phase === "done") return "Submitted";
  if (ui.phase === "failed") return "Not submitted";
  if (ui.phase === "holding") return "Keep holding";
  return d.verdict === "stop" ? "Submit proposal anyway" : "Submit proposal";
}

function submitBlock(d: DraftCard, env: CardEnv, ui: DraftUi, title: string): VNode {
  const mode = submitMode(d, env);
  if (mode === "contradicted") return h("div", { class: "nothing type-label", "data-testid": "c4-nothing" }, verdictGlyph("stop"), h("span", null, "Simulation disagrees. Nothing to submit."));
  if (mode === "expired" && ui.phase !== "done") {
    return h("div", { class: "submit" }, h("span", { class: "expired type-label", "data-testid": "c4-expiry" }, "Draft expired"), followUp("c4-redraft", "Draft again", `Draft this again: ${title}`));
  }
  if (mode === "wallet" || ui.walletLink !== undefined) {
    return h("div", { class: "submit" },
      link("c4-wallet-link", "Open in OpenSquadron to propose", ui.walletLink ?? d.link),
      h("span", { class: "expiry type-mono-small", "data-testid": "c4-expiry" }, draftExpiry(d, env).text));
  }
  const stop = d.verdict === "stop";
  const locked = stop && !ui.ack && ui.phase === "idle";
  const done = ui.phase === "done";
  const failed = ui.phase === "failed";
  const expiry = draftExpiry(d, env);
  const result =
    done
      ? h("div", { class: "result type-label", "data-testid": "c4-result" }, h("span", null, ui.result?.index !== undefined ? `Proposal #${ui.result.index}` : "Proposal created"), link("c4-result-open", "Open in OpenSquadron", ui.result?.link ?? d.link))
      : failed
        ? h("div", { class: "result result-failed type-label", "data-testid": "c4-result" }, h("span", null, ui.reason ?? "Could not submit."), followUp("c4-redraft", "Draft again", `Draft this again: ${title}`))
        : null;
  return h(
    "div",
    { class: "submit" },
    stop && ui.phase === "idle" ? h("label", { class: "ack type-label" }, h("input", { type: "checkbox", "data-testid": "c4-ack", "data-action": "ack", ...(ui.ack ? { checked: "checked" } : {}) }), h("span", null, "I read the warning above")) : null,
    h(
      "button",
      { type: "button", class: `hold type-button hold-${ui.phase}`, "data-testid": "c4-hold", "data-action": "hold", "data-long": stop ? "1" : "0", ...(locked || ui.phase === "submitting" || done || failed ? { disabled: "disabled" } : {}) },
      h("i", { class: "hold-fill", style: `transform:scaleX(${ui.phase === "holding" ? ui.hold : 0})` }),
      h("span", { class: "hold-label", "data-testid": "c4-hold-label" }, holdLabel(d, ui)),
    ),
    ui.phase === "idle" || ui.phase === "holding"
      ? h("div", { class: "proposer type-caption" }, glyph("dartO", true), h("span", null, "Proposed by Treasury agent"), h("span", null, "Signers vote next"))
      : null,
    done || failed ? null : h("span", { class: "expiry type-mono-small", "data-testid": "c4-expiry" }, expiry.text),
    result,
  );
}

function requested(d: DraftCard): string[] {
  const request = d.request;
  switch (request.tool) {
    case "draft_transfer": {
      const a = request.args;
      return ["Send " + a.amount + " " + shortKey(a.mint), "Recipient " + shortKey(a.to)];
    }
    case "draft_swap": {
      const a = request.args;
      return ["Swap " + a.sellAmount + " " + shortKey(a.sellMint), "Receive " + shortKey(a.buyMint), "Get a fresh quote before proposing."];
    }
    case "draft_perp_order": {
      const a = request.args;
      return [(a.op === "close" ? "Close " : "Open ") + a.symbol + " " + a.side, "Notional $" + a.notionalUsd,
        ...(a.collateralUsd ? ["Collateral $" + a.collateralUsd] : []), "Confirm the market and price in the app."];
    }
  }
}

/** A hosted handoff describes the intended recipient. No recipient account has been resolved yet. */
function draftPaymentRole(d: DraftCard): PaymentRole {
  const first = d.actions[0];
  if (d.submitWith === "wallet" && !d.simulation && d.request.tool === "draft_transfer" && first?.kind === "transfer") {
    const a = d.request.args;
    const memo = d.actions[1];
    const notesMatch = a.memo === undefined ? d.actions.length === 1 :
      d.actions.length === 2 && memo?.kind === "memo" && memo.detail === a.memo;
    if (notesMatch && d.multisig === a.multisig && d.vaultIndex === (a.vaultIndex ?? 0) &&
        first.to === a.to && first.amount === a.amount && first.asset.mint === a.mint &&
        d.findings.some(f => f.check === "wallet.review") &&
        d.findings.some(f => f.check === "transfer.recipient" && f.inputs.to === a.to &&
          f.inputs.mint === a.mint && f.inputs.amount === a.amount)) return "requested";
  }
  // Historical drafts can also contain decoded token accounts. Keep uncertain keys neutral.
  const sim = d.simulation;
  if (sim && simulationTag(d).id === "simulated" && d.actions.every(a => a.kind !== "transfer" || a.asset.mint === "SOL" ||
    [a.from, a.to].every(key => sim.diffs.some(diff => diff.account === key &&
      diff.asset.mint === a.asset.mint && diff.asset.decimals === a.asset.decimals)))) return "decodedAccounts";
  return "addresses";
}

function draftSwapLimit(d: DraftCard): VNode | null {
  if (d.request.tool !== "draft_swap") return null;
  const explicit = d.request.args.maxSlippageBps;
  // Only a matching quote check records which default the producer used.
  const quotes = d.findings.filter(f => f.check === "swap.quote");
  const recorded = quotes.length === 1 ? quotes[0]!.inputs.maxSlippageBps : undefined;
  const bps = explicit ?? (recorded && /^(0|[1-9][0-9]{0,4})$/.test(recorded) ? Number(recorded) : NaN);
  const label = Number.isSafeInteger(bps) && bps >= 0 && bps <= 10_000
    ? "Max slippage " + Math.floor(bps / 100) + "." + String(bps % 100).padStart(2, "0") + "%" +
      (explicit === undefined ? " (default)" : "")
    : "Slippage not recorded";
  return h("span", { class: "type-caption", "data-testid": "c4-slippage" }, label);
}

export function draftView(d: DraftCard, env: CardEnv, ui: DraftUi = DRAFT_IDLE): VNode {
  const role = draftPaymentRole(d);
  const payments = paymentSummary(d.actions, role === "decodedAccounts" ? role : "addresses");
  const body = payments ? paymentBlock(d.actions, payments, env.wording, "c4-actions", role)
    : linesBlock(d.actions.length ? actionLines(d.actions, env.wording) : requested(d).slice(1), "c4-actions");
  const sim = simulationTag(d);
  const coingecko = d.findings.some((f) => f.sources.some((s) => s.source === "coingecko"));
  const sourceTimes = d.findings.flatMap((f) => f.sources.map((s) => s.observedAt));
  const title = actionTitle(d.actions, env.wording, payments) || requested(d)[0]!;
  return h(
    "article",
    { class: "card card-draft", "data-testid": "c4", "data-card": "draft" },
    head(env, squadName(undefined, d.multisig), d.observedAt, oldest(d.observedAt, ...sourceTimes)),
    h(
      "div",
      { class: "draft-head" },
      h("span", { class: "placard type-placard" }, "Draft"),
      h("span", { class: "kind type-placard" }, draftKindWord(d.request.tool)),
      h("span", { class: "vault type-placard" }, `Vault ${d.vaultIndex}`),
    ),
    h("h1", { class: "title type-heading", "data-testid": "c4-title" }, keepUnits(title)),
    h("div", { class: "vrow", "data-testid": "c4-verdict" }, chip(d.verdict), d.findings.length > 0 ? h("span", { class: `vnum type-figure vnum-${d.verdict}` }, keepUnits(verdictNumber(d.findings))) : null),
    h(
      "div",
      { class: "cols" },
      h("div", { class: "col col-a" }, findingsBlock(d.findings, "c4-findings", (f) => `c4-finding-${f.check}`)),
      h("div", { class: "col col-b" }, body,
        h("div", { class: "vrow" },
          h("span", { class: `tag tag-${sim.tone} type-tag`, "data-testid": "c4-sim-tag" }, verdictGlyph(sim.tone), h("span", null, sim.text)),
          draftSwapLimit(d))),
    ),
    submitBlock(d, env, ui, title),
    foot(coingecko ? attribution(COINGECKO_ATTRIBUTION, "c4-attribution") : null),
  );
}

// ---- entry ----

/** The tree for a card's structured content; the draft card also takes what the person has done in it. */
export function cardView(data: CardData, env: CardEnv, ui: DraftUi = DRAFT_IDLE): VNode {
  switch (data.kind) {
    case "treasury":
      return treasuryView(data, env);
    case "proposal":
      return proposalView(data, env);
    case "risk":
      return riskView(data, env);
    case "draft":
      return draftView(data, env, ui);
  }
}
