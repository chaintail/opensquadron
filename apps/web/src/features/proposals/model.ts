/**
 * What S09 and S10 show for a proposal, decided from the contract types alone. No React and no DOM,
 * so every rule here runs under `node --test` (model.test.ts).
 *
 * Money and token amounts stay exact strings; arithmetic goes through @opensquadron/risk and every
 * rounding is named where it happens.
 */
import type { AssetRef, DecodedAction, Exact, Member, ProposalView, RiskFlag, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { compare, divide, fromRaw, multiply, subtract } from "@opensquadron/risk";
import { age, clock, shortKey, tokenAmount, usd } from "@opensquadron/ui-web";
import type { TagId } from "@opensquadron/ui-web";
import { describe, parseStoredMessage } from "@opensquadron/decode";
import { verifiedSymbol } from "../../data/live/tokens.ts";
import { assetName as assetLabel } from "../../data/market/prices.ts";
import { isEndpointBehindError } from "../../data/live/index.ts";
import { isExecuteCheckBehind } from "./executeCheck.ts";
import { duration, unlockTime } from "./timing.ts";
import { VENUE_WORDS, W } from "./words.ts";
import type { KindWord } from "./words.ts";

// ---- who is reading ----

/** The key the screen acts for: a connected wallet can sign; a watched key only reads. */
export interface Viewer {
  key: string | null;
  canSign: boolean;
}

export function voters(snapshot: SquadronSnapshot): Member[] {
  return snapshot.members.filter((m) => m.vote);
}

export function memberOf(snapshot: SquadronSnapshot, key: string | null): Member | undefined {
  return key === null ? undefined : snapshot.members.find((m) => m.key === key);
}

/** Watch-only and no identity read the same: no "you" edges, no Needs you tab. */
export function isWatchOnly(viewer: Viewer): boolean {
  return !viewer.canSign || viewer.key === null;
}

// ---- proposal facts ----

export function isOpen(p: ProposalView): boolean {
  return p.status === "active" || p.status === "approved";
}

export function isFinished(p: ProposalView): boolean {
  return p.status === "executed" || p.status === "rejected" || p.status === "cancelled";
}

export function hasVoted(p: ProposalView, key: string): boolean {
  return p.approved.includes(key) || p.rejected.includes(key);
}

export function executionBlock(p: ProposalView, snapshot: SquadronSnapshot): string | undefined {
  if (!p.read.match) return "Endpoints disagree";
  if (p.kind === "batch") return "Batch review unavailable";
  if (p.stale && p.kind === "config") return "Stale settings change";
  if (hasUnknownInstruction(p)) return "Unknown instruction";
  if (unlockTime(p, snapshot) === undefined) return "Unlock time unverified";
  const check = p.executeCheck;
  if (chainLocked(p)) return;
  if (check && (check.scope !== "execute" || check.verdict !== "confirmed")) return "Execute check failed";
  return;
}

export function chainLocked(p: ProposalView): boolean {
  return p.executeCheck?.scope === "execute" && p.executeCheck.verdict === "unconfirmed" && p.executeCheck.reason === "locked";
}

export function unlocked(p: ProposalView, now: UnixMs): boolean {
  return p.read.match && p.status === "approved" && !(p.kind === "config" && p.stale)
    && Number.isSafeInteger(now) && now >= 0 && p.executableAt !== undefined
    && Number.isSafeInteger(p.executableAt) && p.executableAt >= p.statusAt && p.executableAt <= now;
}

/** True when the proposal holds any undecoded instruction or an unknown-program flag. */
export function hasUnknownInstruction(p: ProposalView): boolean {
  return p.actions.length === 0 || p.actions.some((a) => a.kind === "unknown") || p.flags.some((f) => f.code === "UNKNOWN_PROGRAM");
}

export function actionAssets(a: DecodedAction): AssetRef[] {
  if (a.kind === "swap") return [a.sell, a.buy];
  if (a.kind === "transfer" || a.kind === "perp.collateral") return [a.asset];
  if ((a.kind === "perp.open" || a.kind === "perp.close") && a.collateral) return [a.collateral.asset];
  return [];
}

export function unverifiedMints(a: DecodedAction): string[] {
  return actionAssets(a).filter(asset => !verifiedSymbol(asset.mint, asset.decimals)).map(asset => asset.mint);
}

/** Never let a mint's self-reported symbol override the exact identity shown for its amounts. */
export function proposalDescription(a: DecodedAction) {
  const named = (asset: AssetRef) => ({ ...asset, symbol: assetLabel(asset) });
  switch (a.kind) {
    case "swap": return describe({ ...a, sell: named(a.sell), buy: named(a.buy) });
    case "transfer":
    case "perp.collateral": return describe({ ...a, asset: named(a.asset) });
    case "perp.open":
    case "perp.close": return describe(a.collateral ? { ...a, collateral: { ...a.collateral, asset: named(a.collateral.asset) } } : a);
    default: return describe(a);
  }
}

/**
 * The lines the instruction list shows for one action. On a proposal the unknown-instruction block
 * stops, the unknown action's advice about approving becomes the block's own word, so the list and
 * the dock agree; every other line stays as the wording table has it.
 */
export function actionLines(p: ProposalView, a: DecodedAction): readonly string[] {
  const lines = proposalDescription(a).lines;
  if (a.kind !== "unknown" || !hasUnknownInstruction(p)) return lines;
  return lines.map((l) => (/\bapprove\b/i.test(l) ? W.unknownBlockedLine : l));
}

/** A stop flag, a contradicted simulation, a governance change or an agent's settings proposal. */
export function isFlagged(p: ProposalView): boolean {
  if (p.flags.some((f) => f.severity === "danger" || f.code === "AGENT_CONFIG_PROPOSAL")) return true;
  if (p.simulation?.verdict === "contradicted") return true;
  return p.kind === "config" || p.actions.some((a) => a.kind === "config");
}

/** The flag a strip names: the most severe warn or danger flag. */
export function warningFlag(p: ProposalView): RiskFlag | undefined {
  return p.flags.find((f) => f.severity === "danger") ?? p.flags.find((f) => f.severity === "warn");
}

/** Your key can vote and has not, or the proposal is unlocked and your key can execute. */
export function needsYou(p: ProposalView, snapshot: SquadronSnapshot, viewer: Viewer, now: UnixMs): boolean {
  if (isWatchOnly(viewer) || !p.read.match || p.kind === "batch") return false;
  const me = memberOf(snapshot, viewer.key);
  if (!me) return false;
  if (p.status === "active") return !p.stale && me.vote && !hasVoted(p, me.key);
  if (p.status === "approved") return me.execute && unlocked(p, now) && !chainLocked(p) && !executionBlock(p, snapshot);
  return false;
}

export type Tab = "needs" | "active" | "history";
export const TABS: readonly Tab[] = ["needs", "active", "history"];

export function inTab(tab: Tab, p: ProposalView, snapshot: SquadronSnapshot, viewer: Viewer, now: UnixMs): boolean {
  if (tab === "needs") return needsYou(p, snapshot, viewer, now);
  if (tab === "active") return isOpen(p) || p.status === "draft";
  return isFinished(p);
}

/** Newest first: the higher transaction index was created later. */
export function byIndexDesc(a: ProposalView, b: ProposalView): number {
  const x = BigInt(a.index);
  const y = BigInt(b.index);
  return x === y ? 0 : x > y ? -1 : 1;
}

export type StripState = "you" | "flagged" | "ready" | "waiting" | "executed" | "rejected";

export function stripState(p: ProposalView, needs: boolean, now: UnixMs, snapshot?: SquadronSnapshot): StripState {
  if (p.status === "executed") return "executed";
  if (p.status === "rejected" || p.status === "cancelled") return "rejected";
  if (p.status === "draft") return "waiting";
  if (!p.read.match || hasUnknownInstruction(p) || isFlagged(p) || (p.stale && p.status === "active")
    || (snapshot && p.status === "approved" && executionBlock(p, snapshot))) return "flagged";
  if (needs && p.status === "active") return "you";
  if (unlocked(p, now) && !chainLocked(p)) return "ready";
  return "waiting";
}

// ---- actions and words ----

const SETUP = new Set<DecodedAction["kind"]>(["compute.budget", "memo", "account.create", "token.account.create", "perp.account", "perp.collateral"]);

/** The action that names the proposal: the first one that is not budget or account setup. */
export function leadAction(p: ProposalView): DecodedAction | undefined {
  return p.actions.find((a) => !SETUP.has(a.kind)) ?? p.actions[0];
}

export function kindWord(p: ProposalView): KindWord {
  if (p.kind === "config") return "Settings change";
  const a = leadAction(p);
  switch (a?.kind) {
    case "transfer":
      return "Send";
    case "swap":
      return "Swap";
    case "perp.open":
    case "perp.collateral":
    case "perp.account":
      return "Hedge";
    case "perp.close":
      return "Close";
    case "config":
      return "Settings change";
    default:
      return "Unknown";
  }
}

type Perp = Extract<DecodedAction, { kind: "perp.open" | "perp.close" }>;

export function perpActions(p: ProposalView): Perp[] {
  return p.actions.filter((a): a is Perp => a.kind === "perp.open" || a.kind === "perp.close");
}

export function isKeeper(p: ProposalView): boolean {
  return perpActions(p).some((a) => a.settle === "keeper");
}

/** "SOL" from "SOL-PERP". */
export function baseSymbol(market: string): string {
  return market.split("-")[0] ?? market;
}

/** Base size of a perp action: its own, or its USD size at the mark, four places toward zero. */
export function perpBase(a: Perp, mark: Exact | undefined): Exact | undefined {
  if (a.sizeBase !== undefined) return a.sizeBase;
  if (a.sizeUsd !== undefined && mark !== undefined && compare(mark, "0") > 0) return divide(a.sizeUsd, mark, { places: 4, rounding: "towardZero" });
  return undefined;
}

export function perpNotional(a: Perp, mark: Exact | undefined): Exact | undefined {
  if (a.sizeUsd !== undefined) return a.sizeUsd;
  if (a.sizeBase !== undefined && mark !== undefined) return multiply(a.sizeBase, mark);
  return undefined;
}

const SOL_DECIMALS = 9;

/** Only show collateral explicitly decoded for this account and this venue. */
function collateralLine(p: ProposalView, a: Perp): string | undefined {
  const eligible = p.actions.filter((x): x is Extract<DecodedAction, { kind: "perp.collateral" }> =>
    x.kind === "perp.collateral" && x.account === a.account && x.venue === a.venue && x.direction === "deposit");
  const amount = a.collateral ?? (a.kind === "perp.open" && eligible.length === 1 && perpActions(p).length === 1 ? eligible[0] : undefined);
  if (!amount) return undefined;
  return tokenAmount(amount.amount, assetLabel(amount.asset), amount.asset.decimals, "halfEven") + " collateral";
}

/** A leveraged position size and the funds committed to it have different units. */
export function stripAmount(p: ProposalView): string | undefined {
  const a = leadAction(p);
  if (!a) return undefined;
  switch (a.kind) {
    case "transfer":
      return tokenAmount(a.amount, assetLabel(a.asset), a.asset.decimals, "halfEven");
    case "swap":
      return tokenAmount(a.sellAmount, assetLabel(a.sell), a.sell.decimals, "halfEven");
    case "perp.open":
    case "perp.close": {
      const size = a.sizeUsd !== undefined ? usd(a.sizeUsd, "halfEven") + " notional"
        : a.sizeBase !== undefined ? tokenAmount(a.sizeBase, baseSymbol(a.market), SOL_DECIMALS, "halfEven") + " position" : undefined;
      return [size, collateralLine(p, a)].filter(Boolean).join(" · ") || undefined;
    }
    case "perp.collateral":
      return tokenAmount(a.amount, assetLabel(a.asset), a.asset.decimals, "halfEven") + " collateral";
    default:
      return undefined;
  }
}

/** The S10 amount line: "1.0000 SOL short, $130.00 notional" for a perp, the strip amount otherwise. */
export function amountLine(p: ProposalView, mark: Exact | undefined): string | undefined {
  const a = leadAction(p);
  if (a && (a.kind === "perp.open" || a.kind === "perp.close")) {
    const base = perpBase(a, mark);
    const notional = perpNotional(a, mark);
    const side = a.side === "short" ? "short" : "long";
    const size = base === undefined ? undefined : `${tokenAmount(base, baseSymbol(a.market), SOL_DECIMALS, "halfEven")} ${side}`;
    const value = notional === undefined ? undefined : `${usd(notional, "halfEven")} notional`;
    return [size, value, collateralLine(p, a)].filter(Boolean).join(", ") || undefined;
  }
  return stripAmount(p);
}

// ---- simulation ----

export type Verdict = "pass" | "review" | "stop";

export interface SimView {
  verdict: Verdict;
  title: string;
  lines: string[];
  tags: TagId[];
}

export function simView(p: ProposalView): SimView {
  const s = p.simulation;
  if (s?.verdict === "contradicted") return { verdict: "stop", title: W.contradicted, lines: [W.verdictContradicted], tags: ["contradicted"] };
  if (s?.scope !== "innerAsVault" || s.verdict !== "confirmed") return { verdict: "review", title: W.notSimulated, lines: [W.verdictNone], tags: ["notSimulated"] };
  if (isKeeper(p)) return { verdict: "pass", title: W.requestSimulated, lines: [W.verdictKeeperLine, W.verdictKeeperFill], tags: ["requestSimulated", "fillByKeeper"] };
  return { verdict: "pass", title: W.simulatedAsVault, lines: [W.verdictKeeperLine], tags: ["simulatedAsVault"] };
}

// ---- time ----

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Strip age: "now", "4 min", "2 h", then the day "3 Dec". */
export function stripAge(at: UnixMs, now: UnixMs): string {
  const ms = Math.max(0, now - at);
  if (ms < 60_000) return W.now;
  if (ms < 24 * 3_600_000) return age(ms);
  const d = new Date(at);
  return `${d.getDate()} ${MONTHS[d.getMonth()] ?? ""}`;
}

/** History day header: "Today" or "3 Dec". */
export function dayHeader(at: UnixMs, now: UnixMs): string {
  const a = new Date(at);
  const n = new Date(now);
  if (a.getFullYear() === n.getFullYear() && a.getMonth() === n.getMonth() && a.getDate() === n.getDate()) return W.today;
  return `${a.getDate()} ${MONTHS[a.getMonth()] ?? ""}`;
}

export function timeLockLine(snapshot: SquadronSnapshot): string {
  const votes = snapshot.threshold === 1 ? "1 approval" : `${snapshot.threshold} approvals`;
  return snapshot.timeLockSec === 0
    ? `No time lock after ${votes}. A member with Execute can run it immediately.`
    : `The ${duration(snapshot.timeLockSec)} time lock starts after ${votes}.`;
}

export function createdAt(p: ProposalView, now: UnixMs): string {
  return clock(p.statusAt, now);
}

// ---- status ----

export interface StatusView {
  word: string;
  tone: "you" | "pass" | "stop" | "muted" | "ink";
}

export function statusView(p: ProposalView, needs: boolean): StatusView | undefined {
  if (p.stale && p.status === "active") return { word: W.stale, tone: "muted" };
  switch (p.status) {
    case "draft":
      return { word: "Draft", tone: "muted" };
    case "active":
      return { word: W.voting, tone: needs ? "you" : "ink" };
    case "approved":
      return { word: W.approved, tone: "pass" };
    case "rejected":
      return { word: W.rejected, tone: "stop" };
    case "executed":
      return { word: W.executed, tone: "pass" };
    case "cancelled":
      return { word: W.cancelled, tone: "muted" };
    default:
      return undefined;
  }
}

// ---- what changes ----

export interface ChangeRow {
  key: string;
  account: string;
  asset: string;
  /** Signed, with its unit: "−12.5000 SOL", "+0.0700 SOL". */
  change: string;
  up: boolean;
  before?: string;
  after?: string;
  /** Gauge, in percent of the larger side. */
  gauge?: { before: Exact; after: Exact };
}

function accountLabel(address: string, snapshot: SquadronSnapshot): string {
  const v = snapshot.vaults.find((x) => x.address === address);
  return v ? W.vault(v.index) : shortKey(address);
}

function percentOf(part: Exact, whole: Exact): Exact {
  if (compare(whole, "0") <= 0) return "0";
  return divide(multiply(part, "100"), whole, { places: 2, rounding: "towardZero" });
}

export function changeRows(p: ProposalView, snapshot: SquadronSnapshot, mark: Exact | undefined): ChangeRow[] {
  const keeper = isKeeper(p) && perpActions(p).some((a) => a.kind === "perp.open");
  const rows: ChangeRow[] = (p.simulation?.verdict === "confirmed" ? p.simulation.diffs : []).map((d, i) => {
    const symbol = assetLabel(d.asset);
    const before = fromRaw(d.before, d.asset.decimals);
    const after = fromRaw(d.after, d.asset.decimals);
    const delta = subtract(after, before);
    const big = compare(before, after) >= 0 ? before : after;
    return {
      key: `d${i}`,
      account: accountLabel(d.account, snapshot),
      asset: keeper && compare(delta, "0") < 0 ? `${symbol}, ${W.heldUntilFill}` : symbol,
      change: tokenAmount(delta, symbol, d.asset.decimals, "halfEven", "always"),
      up: compare(delta, "0") > 0,
      before: tokenAmount(before, symbol, d.asset.decimals, "halfEven"),
      after: tokenAmount(after, symbol, d.asset.decimals, "halfEven"),
      gauge: { before: percentOf(before, big), after: percentOf(after, big) },
    };
  });
  if (keeper) {
    for (const [i, a] of perpActions(p).entries()) {
      if (a.kind !== "perp.open") continue;
      const base = perpBase(a, i === 0 ? mark : undefined);
      if (base === undefined) continue;
      const symbol = baseSymbol(a.market);
      rows.push({
        key: `p${i}`,
        account: W.position(VENUE_WORDS[a.venue]),
        asset: `${a.market} ${a.side}`,
        change: tokenAmount(base, symbol, SOL_DECIMALS, "halfEven", "always"),
        up: true,
      });
    }
  }
  return rows;
}

// ---- approvals ----

export type VoteState = "approved" | "rejected" | "you" | "notYet";

export interface ApprovalRow {
  key: string;
  label: string;
  isYou: boolean;
  state: VoteState;
}

export function approvalRows(p: ProposalView, snapshot: SquadronSnapshot, viewer: Viewer): ApprovalRow[] {
  const yourTurn = !isWatchOnly(viewer) && p.status === "active" && !p.stale;
  return voters(snapshot).map((m) => {
    const isYou = !isWatchOnly(viewer) && m.key === viewer.key;
    const state: VoteState = p.approved.includes(m.key) ? "approved" : p.rejected.includes(m.key) ? "rejected" : isYou && yourTurn ? "you" : "notYet";
    return { key: m.key, label: m.label ?? shortKey(m.key), isYou, state };
  });
}

export function formationInput(p: ProposalView, snapshot: SquadronSnapshot, needs: boolean) {
  return {
    voters: voters(snapshot).length,
    threshold: p.threshold,
    approved: p.approved.length,
    rejected: p.rejected.length,
    yourTurn: needs && p.status === "active",
    isRejected: p.status === "rejected",
  };
}

// ---- dock ----

export type SignAction = "approve" | "reject" | "approve-anyway" | "approve-execute" | "execute" | "cancel";

export type DockState =
  | { kind: "none" }
  | { kind: "vote"; flagged: boolean; approveExecute: boolean }
  | { kind: "unknown"; canReject: boolean; canCancel: boolean }
  | { kind: "mismatch" }
  | { kind: "waiting"; more: number }
  | { kind: "locked"; executableAt: UnixMs; canCancel: boolean }
  | { kind: "ready"; canExecute: boolean; canCancel: boolean }
  | { kind: "execFailed"; reason?: string; canCancel: boolean }
  | { kind: "repropose"; href: string; canCancel: boolean }
  | { kind: "settlement" }
  | { kind: "rejected" | "cancelled" }
  | { kind: "watch" };

export function dockState(p: ProposalView, snapshot: SquadronSnapshot, viewer: Viewer, now: UnixMs): DockState {
  if (p.status === "rejected" || p.status === "cancelled") return { kind: p.status };
  if (p.status === "executed") return isKeeper(p) ? { kind: "settlement" } : { kind: "none" };
  if (!isOpen(p) || (p.stale && p.status === "active") || p.kind === "batch") return { kind: "none" };
  if (!p.read.match) return { kind: "mismatch" };
  if (isWatchOnly(viewer)) return { kind: "watch" };
  const me = memberOf(snapshot, viewer.key);
  if (!me) return { kind: "none" };
  const canCancel = me.vote && !p.cancelled.includes(me.key);
  if (hasUnknownInstruction(p)) {
    if (p.status === "active") return { kind: "unknown", canReject: me.vote && !hasVoted(p, me.key), canCancel: false };
    return { kind: "unknown", canReject: false, canCancel };
  }
  if (p.status === "active") {
    if (me.vote && !hasVoted(p, me.key)) {
      const meets = p.approved.length + 1 >= p.threshold;
      return { kind: "vote", flagged: isFlagged(p), approveExecute: snapshot.timeLockSec === 0 && meets && me.execute };
    }
    if (p.approved.includes(me.key)) return { kind: "waiting", more: Math.max(0, p.threshold - p.approved.length) };
    return { kind: "none" };
  }
  const at = unlockTime(p, snapshot);
  if (at === undefined) return { kind: "execFailed", reason: executionBlock(p, snapshot), canCancel };
  if (!unlocked(p, now)) return { kind: "locked", executableAt: at, canCancel };
  const check = p.executeCheck;
  if (check && (check.scope !== "execute" || check.verdict !== "confirmed")) {
    if (me.initiate && (check.reason === "priceBandPassed" || check.reason === "venueRefusesFill")) {
      const a = leadAction(p);
      if (a?.kind === "swap" && p.vaultIndex !== undefined) {
        const query = new URLSearchParams({ vault: String(p.vaultIndex), from: a.sell.mint, to: a.buy.mint });
        return { kind: "repropose", href: `/s/${encodeURIComponent(p.multisig)}/swap?${query}`, canCancel };
      }
    }
    if (check.reason !== "locked" && !isExecuteCheckBehind(check)) return { kind: "execFailed", reason: check.error, canCancel };
  }
  return { kind: "ready", canExecute: me.execute && check?.scope === "execute" && check.verdict === "confirmed", canCancel };
}

// ---- read state classification ----

export interface ProposalListReadState {
  loading: boolean;
  failed: boolean;
  autoRecheck: boolean;
  squadBehind: boolean;
  listBehind: boolean;
}

/** Keeps S09 in checking skeleton or stale cached strips with auto-recheck when an endpoint is behind. */
export function classifyProposalListReads(input: {
  hasSnapshot: boolean;
  hasProposals: boolean;
  squadError: unknown;
  listError: unknown;
}): ProposalListReadState {
  const squadBehind = Boolean(input.squadError) && isEndpointBehindError(input.squadError);
  const listBehind = Boolean(input.listError) && isEndpointBehindError(input.listError);
  const failed = (Boolean(input.squadError) && !squadBehind) || (Boolean(input.listError) && !listBehind);
  const loading = !input.hasSnapshot || !input.hasProposals;
  return {
    loading,
    failed,
    autoRecheck: squadBehind || listBehind,
    squadBehind,
    listBehind,
  };
}

export interface ProposalDetailReadState {
  loading: boolean;
  failed: boolean;
  autoRecheck: boolean;
  squadBehind: boolean;
  proposalBehind: boolean;
}

/** Keeps S10 in checking skeleton or stale cached detail with auto-recheck when an endpoint is behind. */
export function classifyProposalDetailReads(input: {
  hasSnapshot: boolean;
  hasProposal: boolean;
  squadError: unknown;
  proposalError: unknown;
}): ProposalDetailReadState {
  const squadBehind = Boolean(input.squadError) && isEndpointBehindError(input.squadError);
  const proposalBehind = Boolean(input.proposalError) && isEndpointBehindError(input.proposalError);
  const failed = (Boolean(input.squadError) && !squadBehind) || (Boolean(input.proposalError) && !proposalBehind);
  const loading = !input.hasSnapshot || !input.hasProposal;
  return {
    loading,
    failed,
    autoRecheck: squadBehind || proposalBehind,
    squadBehind,
    proposalBehind,
  };
}

export function proposalsHref(multisig: string, tab?: Tab): string {
  const base = `/s/${encodeURIComponent(multisig)}/proposals`;
  return tab && tab !== "needs" ? `${base}?tab=${tab}` : base;
}

export function detailHref(multisig: string, index: string, tab?: Tab): string {
  const base = `/s/${encodeURIComponent(multisig)}/proposals/${encodeURIComponent(index)}`;
  return tab && tab !== "needs" ? `${base}?tab=${tab}` : base;
}

/** The route segment the sign sheet (S11) reads for each dock verb. */
const SIGN_SLUG: Record<SignAction, string> = {
  approve: "approve",
  "approve-anyway": "approve",
  "approve-execute": "approve-and-execute",
  reject: "reject",
  execute: "execute",
  cancel: "cancel",
};

/** The sign sheet (S11) route a dock verb opens. */
export function signHref(multisig: string, index: string, action: SignAction): string {
  return `/s/${encodeURIComponent(multisig)}/proposals/${encodeURIComponent(index)}/sign/${SIGN_SLUG[action]}`;
}

/** Initials for an avatar: "Treasury agent" -> "TA". */
export function initials(label: string): string {
  const words = label.split(/\s+/).filter(Boolean);
  const first = words[0]?.[0] ?? "";
  const second = words[1]?.[0] ?? words[0]?.[1] ?? "";
  return `${first}${second}`.toUpperCase();
}

/** "accountCount" -> "Account count". */
export function evidenceLabel(key: string): string {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// ---- raw instructions ----

/** One account of a raw instruction: a key in the message, or an entry of an address lookup table. */
export type RawKey =
  | { pubkey: string; isSigner: boolean; isWritable: boolean }
  | { table: string; entry: number; isSigner: false; isWritable: boolean };

export interface RawInstruction {
  programId: RawKey;
  keys: RawKey[];
  dataHex: string;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The stored message as instructions, exactly as the proposal account holds it. The read path stores
 * the message in the compact encoding (SmallVec lengths). Accounts loaded through a lookup table are
 * named by table and entry: the raw view shows what is stored, the decoded view what it resolves to.
 * Null when the bytes are not a stored message.
 */
export function rawInstructions(innerMessageB64: string | undefined): RawInstruction[] | null {
  if (!innerMessageB64) return null;
  try {
    const bin = atob(innerMessageB64);
    const msg = parseStoredMessage(Uint8Array.from(bin, (c) => c.charCodeAt(0)), "compact");
    const statics = msg.accountKeys.map((k) => k.toBase58());
    const n = statics.length;
    const loadedWritable = msg.addressTableLookups.flatMap((t) => Array.from(t.writableIndexes, (entry) => ({ table: t.accountKey.toBase58(), entry })));
    const loadedReadonly = msg.addressTableLookups.flatMap((t) => Array.from(t.readonlyIndexes, (entry) => ({ table: t.accountKey.toBase58(), entry })));
    const key = (i: number): RawKey => {
      if (i < n) {
        const isSigner = i < msg.numSigners;
        const isWritable = isSigner ? i < msg.numWritableSigners : i < msg.numSigners + msg.numWritableNonSigners;
        return { pubkey: statics[i]!, isSigner, isWritable };
      }
      const w = loadedWritable[i - n];
      if (w) return { ...w, isSigner: false, isWritable: true };
      const r = loadedReadonly[i - n - loadedWritable.length];
      if (r) return { ...r, isSigner: false, isWritable: false };
      throw new Error("Account index outside the message");
    };
    return msg.instructions.map((ix) => ({
      programId: key(ix.programIdIndex),
      keys: Array.from(ix.accountIndexes, key),
      dataHex: hex(Uint8Array.from(ix.data)),
    }));
  } catch {
    return null;
  }
}
