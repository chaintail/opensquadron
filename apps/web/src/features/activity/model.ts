/**
 * What S15 shows and exports, decided from the contract types alone. No React and no DOM, so every
 * rule here runs under `node --test` (model.test.ts, export.test.ts).
 *
 * One row is one executed proposal. Money and token amounts stay exact strings; arithmetic goes
 * through @opensquadron/risk and every rounding is named where it happens. A figure the data does
 * not carry stays null: nothing here guesses a price, an amount or a signature.
 */
import type { Address, AssetRef, DecodedAction, Exact, Member, PricePoint, ProposalStatus, ProposalView, Settlement, Sig, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { actionKind, breakdown, composite, compositeTitle, mainActions, matchesDetail, type ActionDetail } from "./actionDetails.ts";
import { assetName } from "../../data/market/prices.ts";
import { proposalDescription } from "../proposals/model.ts";
import { paymentReview } from "../proposals/payments.ts";
import { multiply, quantize } from "@opensquadron/risk";
import { shortKey, tokenAmount, usd } from "@opensquadron/ui-web";
import { KIND_FILTERS, KIND_WORD, VENUE_WORDS, W } from "./words.ts";

// ---- kinds ----

export type Kind = "batch" | "send" | "swap" | "hedge" | "settings" | "other";
export type KindFilter = (typeof KIND_FILTERS)[number];
export { KIND_FILTERS, KIND_WORD };

const SETUP = new Set<DecodedAction["kind"]>(["compute.budget", "memo", "account.create", "token.account.create", "perp.account"]);

/** The action that names the proposal: the first one that is not budget, memo or account setup. */
export function leadAction(p: Pick<ProposalView, "actions">): DecodedAction | undefined {
  return p.actions.find((a) => !SETUP.has(a.kind)) ?? p.actions[0];
}

export function kindOf(p: ProposalView): Kind {
  if (p.kind === "batch") return "batch";
  if (p.kind === "config") return "settings";
  const kinds = new Set(mainActions(p).map(actionKind));
  if (kinds.size > 1) return "other";
  const first = mainActions(p)[0] ?? leadAction(p);
  return first ? actionKind(first) : "other";
}

// ---- money moved ----

export interface Moved {
  asset: AssetRef;
  amount: Exact;
}

/**
 * The money the lead action moved: the amount sent, the amount sold, or the collateral put up. A
 * perpetual with no collateral moves none; its size is a notional, which is not money moved.
 */
export function movedBy(a: DecodedAction | undefined): Moved | null {
  if (!a) return null;
  switch (a.kind) {
    case "transfer":
      return { asset: a.asset, amount: a.amount };
    case "swap":
      return { asset: a.sell, amount: a.sellAmount };
    case "perp.open":
    case "perp.close":
      return a.collateral ? { asset: a.collateral.asset, amount: a.collateral.amount } : null;
    case "perp.collateral":
      return { asset: a.asset, amount: a.amount };
    default:
      return null;
  }
}

// ---- who ----

export interface Contact {
  label: string;
  address: Address;
}

/** The squadron's own members, as contacts. The address book comes first where a key repeats. */
export function contactsOf(book: readonly Contact[], members: readonly Member[]): Contact[] {
  const out = [...book];
  for (const m of members) {
    if (m.label === undefined || out.some((c) => c.address === m.key)) continue;
    out.push({ label: m.label, address: m.key });
  }
  return out;
}

export function counterpartyOf(a: DecodedAction | undefined, contacts: readonly Contact[], snapshot: SquadronSnapshot): { text: string; address?: Address } {
  const named = (address: Address): string => {
    const vault = snapshot.vaults.find((v) => v.address === address);
    if (vault) return vault.name ?? W.vault(vault.index);
    return contacts.find((c) => c.address === address)?.label ?? shortKey(address);
  };
  if (!a) return { text: W.noCounterparty };
  switch (a.kind) {
    case "transfer":
      return { text: a.asset.mint === "SOL" ? named(a.to) : "Token account " + shortKey(a.to), address: a.to };
    case "swap":
      return { text: a.route };
    case "perp.open":
    case "perp.close":
    case "perp.collateral":
    case "perp.account":
      return { text: VENUE_WORDS[a.venue] };
    case "config":
      return { text: W.thisSquadron };
    default:
      return { text: W.noCounterparty };
  }
}

// ---- price at the time ----

/** A price counts as "at the time" within this distance of the execution. Series are daily at the longest range. */
export const PRICE_WINDOW_MS = 36 * 3_600_000;

/** The recorded point nearest to `at` and within the window; the earlier point wins a tie. */
export function priceAt(points: readonly PricePoint[], at: UnixMs): PricePoint | null {
  let best: PricePoint | null = null;
  let gap = Infinity;
  for (const p of points) {
    const d = Math.abs(p.t - at);
    if (d > PRICE_WINDOW_MS) continue;
    if (d < gap || (d === gap && best !== null && p.t < best.t)) {
      best = p;
      gap = d;
    }
  }
  return best;
}

export type PriceBook = Readonly<Record<string, readonly PricePoint[] | undefined>>;

/** Dollars at the time, two places, half to even. Null when the data holds no price near the time. */
export function usdAt(moved: Moved | null, at: UnixMs, book: PriceBook): { usd: Exact; priceAt: UnixMs } | null {
  if (!moved) return null;
  const point = priceAt(book[moved.asset.mint] ?? [], at);
  if (!point) return null;
  return { usd: quantize(multiply(moved.amount, point.price), { places: 2, rounding: "halfEven" }), priceAt: point.t };
}

// ---- rows ----

export interface PaymentLine {
  from: Address;
  to: Address;
  amount: Exact;
  mint: Address;
  decimals: number;
  asset: string;
  contact?: string;
}

export interface ActivityRow {
  /** In transaction order, including each occurrence of a repeated destination. */
  payments?: PaymentLine[];
  /** Only the public record, never the raw message, memo or token symbols. */
  actionDetails?: ActionDetail[];
  actionKinds?: Kind[];
  composite?: boolean;
  repeatedDestination?: boolean;
  index: string;
  /** When the proposal executed, from the chain's own status time. */
  at: UnixMs;
  kind: Kind;
  title: string;
  vaultIndex: number | null;
  vaultLabel: string | null;
  counterparty: string;
  counterpartyAddress?: Address;
  asset: string | null;
  mint: string | null;
  amount: Exact | null;
  amountText: string | null;
  usd: Exact | null;
  usdText: string | null;
  priceAt: UnixMs | null;
  fillSignature: Sig | null;
  /** True when a keeper fills the request after execute, so a fill signature may still arrive. */
  keeper: boolean;
  label: string;
}

export interface RowInputs {
  snapshot: SquadronSnapshot;
  contacts: readonly Contact[];
  prices: PriceBook;
  settlements: Readonly<Record<string, Settlement | null | undefined>>;
  /** The person's own labels by proposal index. */
  labels: Readonly<Record<string, string | undefined>>;
}

export function isKeeper(p: ProposalView): boolean {
  return p.kind !== "batch" && !composite(p) && p.actions.some((a) => (a.kind === "perp.open" || a.kind === "perp.close") && a.settle === "keeper");
}

export function titleOf(p: ProposalView): string {
  if (p.kind === "batch") return "Batch #" + p.index;
  if (composite(p)) return compositeTitle(p);
  const a = leadAction(p);
  return paymentReview(p.actions)?.heading ?? (a ? proposalDescription(a).title : `#${p.index}`);
}

export function rowOf(p: ProposalView, input: RowInputs): ActivityRow {
  // A batch header has no action-level ledger. Even an available first item
  // is neither the total movement nor evidence of a settlement for the batch.
  const batch = p.kind === "batch";
  const lead = batch ? undefined : leadAction(p);
  const payments = batch ? null : paymentReview(p.actions);
  const mixed = !batch && composite(p);
  const details = mixed || (payments && !payments.total) ? breakdown(p, input.snapshot) : null;
  const moved = mixed ? details?.deposit ?? null : payments ? payments.total : movedBy(lead);
  const worth = usdAt(moved, p.statusAt, input.prices);
  const who = batch ? { text: "Separate items" }
    : mixed ? { text: details?.who ?? "See individual actions" } : payments && payments.destinations > 1
    ? { text: payments.destinations + (payments.lines.every(a => a.asset.mint === "SOL") ? " addresses"
      : payments.lines.every(a => a.asset.mint !== "SOL") ? " token accounts" : " destinations") }
    : counterpartyOf(payments?.lines[0] ?? lead, input.contacts, input.snapshot);
  const settlement = batch || mixed ? undefined : input.settlements[p.index];
  const symbol = moved ? assetName(moved.asset) : null;
  const vault = p.vaultIndex === undefined ? undefined : input.snapshot.vaults.find((v) => v.index === p.vaultIndex);
  return {
    index: p.index,
    at: p.statusAt,
    kind: kindOf(p),
    title: details?.deposit ? (p.actions.length === 3 ? "Phoenix collateral deposit" : "Phoenix collateral deposit and order") : titleOf(p),
    ...(details && { actionDetails: details.entries, actionKinds: details.kinds, composite: mixed }),
    vaultIndex: p.vaultIndex ?? null,
    vaultLabel: p.vaultIndex === undefined ? null : (vault?.name ?? W.vault(p.vaultIndex)),
    ...(payments && {
      payments: payments.lines.map(a => ({
        from: a.from, to: a.to, amount: a.amount, mint: a.asset.mint, decimals: a.asset.decimals, asset: assetName(a.asset),
        ...(a.asset.mint === "SOL" && { contact: counterpartyOf(a, input.contacts, input.snapshot).text }),
      })),
      repeatedDestination: payments.repeated,
    }),
    counterparty: who.text,
    ...(who.address === undefined ? {} : { counterpartyAddress: who.address }),
    asset: symbol,
    mint: moved ? moved.asset.mint : null,
    amount: moved ? moved.amount : null,
    amountText: payments ? payments.total?.display ?? null
      : moved && symbol ? tokenAmount(moved.amount, symbol, moved.asset.decimals, "halfEven") : null,
    usd: worth ? worth.usd : null,
    usdText: worth ? usd(worth.usd, "halfEven") : null,
    priceAt: worth ? worth.priceAt : null,
    fillSignature: settlement?.state === "filled" && settlement.fillSig ? settlement.fillSig : null,
    keeper: isKeeper(p),
    label: input.labels[p.index] ?? "",
  };
}

/** The distinct mints whose price history the rows need, in first-seen order. */
export function mintsOf(proposals: readonly ProposalView[]): string[] {
  const out: string[] = [];
  for (const p of proposals) {
    if (p.kind === "batch" || composite(p)) continue;
    const payments = paymentReview(p.actions);
    const moved = payments ? payments.total : movedBy(leadAction(p));
    if (moved && !out.includes(moved.asset.mint)) out.push(moved.asset.mint);
  }
  return out;
}

/** Executed proposals, newest execution first. Use the full index to break same-second ties. */
export function executedOf(proposals: readonly ProposalView[]): ProposalView[] {
  return proposals.filter((p) => p.status === "executed").sort((a, b) => b.statusAt - a.statusAt || (BigInt(b.index) < BigInt(a.index) ? -1 : BigInt(b.index) > BigInt(a.index) ? 1 : 0));
}

export function activityRows(proposals: readonly ProposalView[], input: RowInputs): ActivityRow[] {
  return executedOf(proposals).map((p) => rowOf(p, input));
}

// ---- filters ----

export type VaultFilter = "all" | number;

export interface Filters {
  kind: KindFilter;
  vault: VaultFilter;
  search?: string;
}

/** Approved and cancelled batch headers cannot tell us whether money moved.
 * Keep them out of executed rows, and let the exact review check progress. */
export function batchesToCheck(proposals: readonly ProposalView[], f: Filters): ProposalView[] {
  if (f.kind !== "all" && f.kind !== "batch") return [];
  const term = f.search?.trim() ?? "";
  return proposals.filter(p => {
    if (p.kind !== "batch" || (p.status !== "approved" && p.status !== "cancelled")) return false;
    if (f.vault !== "all" && p.vaultIndex !== f.vault) return false;
    if (!term) return true;
    if (/^#?\d+$/.test(term)) return p.index === term.replace(/^#/, "");
    return ("batch " + p.status).includes(term.toLowerCase());
  }).sort((a, b) => b.statusAt - a.statusAt || (BigInt(b.index) < BigInt(a.index) ? -1 : 1));
}

export function applyFilters(rows: readonly ActivityRow[], f: Filters): ActivityRow[] {
  const needle = f.search?.trim() ?? "";
  const lower = needle.toLowerCase();
  return rows.filter((r) => {
    if ((f.kind !== "all" && r.kind !== f.kind && !r.actionKinds?.includes(f.kind)) || (f.vault !== "all" && r.vaultIndex !== f.vault)) return false;
    if (!needle) return true;
    if (/^#\d+$/.test(needle)) return r.index === needle.slice(1);
    if (r.actionDetails && matchesDetail(r.actionDetails, needle)) return true;
    if (r.index === needle || r.amount === needle || r.payments?.some(p => p.amount === needle)) return true;
    if (/^\d{1,31}$/.test(needle)) return false;
    if (r.payments?.some(p => p.mint.includes(needle) || p.from.includes(needle) || p.to.includes(needle)
      || p.asset.toLowerCase().includes(lower) || p.contact?.toLowerCase().includes(lower))) return true;
    // Public keys and signatures are case-sensitive. Names and personal labels are not.
    if ([r.mint, r.counterpartyAddress, r.fillSignature].some((v) => v?.includes(needle))) return true;
    return [r.kind, r.title, r.label, r.vaultLabel, r.asset, r.counterparty]
      .some((v) => v?.toLowerCase().includes(lower));
  });
}

export function resolveKind(value: string | null): KindFilter {
  return (KIND_FILTERS as readonly string[]).includes(value ?? "") ? (value as KindFilter) : "all";
}

export function resolveVault(value: string | null, snapshot: Pick<SquadronSnapshot, "vaults">): VaultFilter {
  if (value === null || value === "all" || !/^(0|[1-9][0-9]{0,2})$/.test(value)) return "all";
  const n = Number(value);
  return snapshot.vaults.some((v) => v.index === n) ? n : "all";
}

export function vaultOptions(snapshot: Pick<SquadronSnapshot, "vaults">): { index: number; label: string }[] {
  return [...snapshot.vaults].sort((a, b) => a.index - b.index).map((v) => ({ index: v.index, label: v.name ?? W.vault(v.index) }));
}

// ---- days ----

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Today" or "3 Dec" (and the year when it is not this one). */
export function dayHeader(at: UnixMs, now: UnixMs): string {
  const a = new Date(at);
  const n = new Date(now);
  if (a.getFullYear() === n.getFullYear() && a.getMonth() === n.getMonth() && a.getDate() === n.getDate()) return W.today;
  const day = `${a.getDate()} ${MONTHS[a.getMonth()] ?? ""}`;
  return a.getFullYear() === n.getFullYear() ? day : `${day} ${a.getFullYear()}`;
}

export function groupByDay(rows: readonly ActivityRow[], now: UnixMs): { key: string; header: string; rows: ActivityRow[] }[] {
  const out: { key: string; header: string; rows: ActivityRow[] }[] = [];
  for (const r of rows) {
    const d = new Date(r.at);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const last = out[out.length - 1];
    if (last && last.key === key) last.rows.push(r);
    else out.push({ key, header: dayHeader(r.at, now), rows: [r] });
  }
  return out;
}

// ---- rent reclaim ----

export type BlockedReason = "noCollector" | "open" | "approved" | "batch";
export type ReclaimState = { state: "closable" } | { state: "blocked"; reason: BlockedReason };

/** What the close rule needs to know about one proposal. */
export interface CloseFacts {
  kind: "vault" | "config" | "batch";
  status: ProposalStatus | "none";
  stale: boolean;
  collector: Address | null;
}

/**
 * Which proposals the program lets a member close, from the table in packages/squads/src/close:
 * executed, rejected and cancelled close; draft, active and no proposal at all close once stale;
 * approved closes once stale only when it is a settings proposal (an approved vault proposal can
 * still execute). Rent goes to the multisig's rent collector, so none without one.
 */
export function closeRule(f: CloseFacts): ReclaimState {
  if (f.kind === "batch") return { state: "blocked", reason: "batch" };
  if (f.collector === null) return { state: "blocked", reason: "noCollector" };
  if (f.status === "executed" || f.status === "rejected" || f.status === "cancelled") return { state: "closable" };
  if (f.status === "approved") return f.kind === "config" && f.stale ? { state: "closable" } : { state: "blocked", reason: "approved" };
  return f.stale ? { state: "closable" } : { state: "blocked", reason: "open" };
}

type CloseSnapshot = Pick<SquadronSnapshot, "rentCollector" | "staleTransactionIndex">;

export function reclaimState(p: ProposalView, snapshot: CloseSnapshot): ReclaimState {
  return closeRule({
    kind: p.kind,
    status: p.status,
    stale: p.stale || BigInt(p.index) <= BigInt(snapshot.staleTransactionIndex),
    collector: snapshot.rentCollector,
  });
}

export function reclaimable(proposals: readonly ProposalView[], snapshot: CloseSnapshot): ProposalView[] {
  return [...proposals]
    .filter((p) => reclaimState(p, snapshot).state === "closable")
    .sort((a, b) => (BigInt(b.index) < BigInt(a.index) ? -1 : BigInt(b.index) > BigInt(a.index) ? 1 : 0));
}

export function statusWord(p: ProposalView): string {
  switch (p.status) {
    case "executed":
      return W.statusExecuted;
    case "rejected":
      return W.statusRejected;
    case "cancelled":
      return W.statusCancelled;
    default:
      return W.statusStale;
  }
}

// ---- labels ----

export const LABELS_KEY = "opensquadron.activity.labels.v2";
export const LEGACY_LABELS_KEY = "opensquadron.activity.labels.v1";
export const LABEL_MAX = 80;

export function labelsKey(
  network: string,
  identity: { mode: "none" } | { mode: "watch" | "wallet"; key: string },
  multisig: string,
): string {
  const who = identity.mode === "none" ? "local" : identity.key;
  return [LABELS_KEY, network, identity.mode, who, multisig].join(":");
}

type LabelReader = Pick<Storage, "getItem">;
type LabelWriter = Pick<Storage, "getItem" | "setItem">;
type Labels = Record<string, string>;

const indexPattern = /^(?:0|[1-9][0-9]{0,19})$/;
const cleanLabel = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);

function checkedLabels(value: unknown): Labels {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid labels");
  const labels: Labels = {};
  for (const [index, text] of Object.entries(value)) {
    if (!indexPattern.test(index) || typeof text !== "string" || text.length > LABEL_MAX) throw new Error("invalid label");
    const clean = cleanLabel(text);
    if (clean) labels[index] = clean;
  }
  return labels;
}

export function readLabels(scope: string, storage: LabelReader | null): Labels {
  try {
    return checkedLabels(JSON.parse(storage?.getItem(scope) ?? "{}"));
  } catch {
    return {};
  }
}

/** Old notes were shared by every identity. Only show them in an explicit recovery preview. */
export function legacyLabels(multisig: string, storage: LabelReader | null): Labels {
  try {
    const data: unknown = JSON.parse(storage?.getItem(LEGACY_LABELS_KEY) ?? "{}");
    if (data && typeof data === "object" && Object.hasOwn(data, multisig)) {
      return checkedLabels((data as Record<string, unknown>)[multisig]);
    }
  } catch { /* Never modify an unreadable legacy store. */ }
  return {};
}

export class LabelConflict extends Error {}

function updateLabels(scope: string, storage: LabelWriter | null, update: (next: Labels) => void): Labels {
  if (!storage) throw new Error("storage unavailable");
  const raw = storage.getItem(scope);
  const next = checkedLabels(JSON.parse(raw ?? "{}"));
  update(next);
  const result = JSON.stringify(next);
  if (storage.getItem(scope) !== raw) throw new LabelConflict();
  storage.setItem(scope, result);
  if (storage.getItem(scope) !== result) throw new LabelConflict();
  return next;
}

/** Only edit the version the person saw. Other proposals may have changed in another tab. */
export function writeLabel(
  scope: string, index: string, text: string, storage: LabelWriter | null, expected?: string,
): Labels {
  return updateLabels(scope, storage, (next) => {
    if (!indexPattern.test(index)) throw new Error("invalid index");
    if (expected !== undefined && (next[index] ?? "") !== expected) throw new LabelConflict();
    const clean = cleanLabel(text);
    if (clean) next[index] = clean;
    else delete next[index];
  });
}
