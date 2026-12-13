/**
 * What the sheet may offer and how it reads, as pure rules over the device's two-endpoint read.
 * No DOM and no network here, so every rule runs under `node --test`.
 */
import type { Address, DecodedAction, ProposalView, RiskFlag, Sig, WordingTable } from "@opensquadron/contracts";
import { WORDING } from "@opensquadron/decode";
import { decimalParts, MINUS, NBSP, tokenPlaces } from "@opensquadron/ui-web";
import { assetName } from "../../data/market/prices.ts";
import { cancellationVotes } from "../proposals/timing.ts";
import { proposalDescription } from "../proposals/model.ts";
import { paymentReview } from "../proposals/payments.ts";
import { isOrder, venueTerms, type Movement, type Order } from "../proposals/venueTerms.ts";
import { isEndpointBehindError, isNotFoundError } from "../../data/live/index.ts";
import type { HoldVerb } from "@opensquadron/ui-web";
import type { SheetAction, SigningRead } from "./engine.ts";

export const VERB_PLACARD: Record<SheetAction, string> = {
  approve: "Approve",
  reject: "Reject",
  cancel: "Vote to cancel",
  execute: "Execute",
  approveAndExecute: "Approve and execute",
};

export const RESULT_WORD: Record<SheetAction, string> = {
  approve: "Approved",
  reject: "Voted to reject",
  cancel: "Voted to cancel",
  execute: "Executed",
  approveAndExecute: "Executed",
};

/** Transaction confirmation proves a vote landed. Only the proposal account
 * proves a terminal status, and a competing execution can win in the meantime. */
export function resultWord(action: SheetAction, after?: SigningRead): string {
  if (action === "cancel" && after?.status === "cancelled") return "Cancelled";
  if (action === "reject" && after?.status === "rejected") return "Rejected";
  if (action === "approve" && after?.status !== "approved" && after?.status !== "executed") return "Voted to approve";
  return RESULT_WORD[action];
}

export function cancelOutcome(read: SigningRead, key: Address): string {
  const votes = cancellationVotes(read.cancelled, read.members);
  const next = votes.length + (votes.includes(key) ? 0 : 1);
  if (read.batch) {
    return next >= read.threshold
      ? `This vote would stop the remaining items if it lands next (${next} of ${read.threshold}).`
      : `${next} of ${read.threshold} votes to cancel. The remaining items can still run.`;
  }
  return next >= read.threshold
    ? `Cancels the proposal if your vote lands next (${next} of ${read.threshold}).`
    : `${next} of ${read.threshold} votes to cancel. A partial vote doesn’t pause execution.`;
}

export function rejectionReceipt(after?: SigningRead): string {
  if (!after) return "Vote confirmed. Current proposal status unavailable.";
  if (after.status === "rejected") return "The rejection threshold was reached.";
  if (after.status === "executed") return "The proposal executed before rejection reached the threshold.";
  if (after.status === "approved") return "The proposal was approved before rejection reached the threshold.";
  if (after.status === "cancelled") return "The proposal was cancelled.";
  if (after.stale) return "Voting closed after a settings change.";
  if (after.status !== "active" || !after.rejected.length) return "Vote confirmed. Refresh to check the proposal.";
  return `${after.rejected.length} of ${after.rejectCutoff} votes to reject. Voting is still open.`;
}

export function cancellationReceipt(after?: SigningRead): string {
  if (!after) return "Vote confirmed. Current proposal status unavailable.";
  if (after.batch) {
    const { executed, size } = after.batch;
    if (after.status === "executed") return `All ${size} items ran before the batch could be cancelled.`;
    if (after.status === "cancelled") return `${executed} of ${size} items ran. Cancellation stopped the remaining ${size - executed}.`;
    if (after.status === "approved") {
      const votes = cancellationVotes(after.cancelled, after.members).length;
      return `${votes} of ${after.threshold} votes to cancel. ${executed} of ${size} items have run. The batch can continue.`;
    }
  }
  if (after.status === "executed") return "The proposal executed before cancellation reached the threshold.";
  if (after.status === "cancelled") return "The cancellation threshold was reached.";
  const count = cancellationVotes(after.cancelled, after.members).length;
  if (after.status !== "approved" || !count) return "Vote confirmed. Refresh to check the proposal.";
  if (after.txKind === "config" && after.stale) return `${count} of ${after.threshold} votes to cancel. Stale settings cannot execute.`;
  return `${count} of ${after.threshold} votes to cancel. Execution remains possible after the lock.`;
}

/** The hold verb for each action: approve-and-execute is held as an approval. */
export const HOLD_VERB: Record<SheetAction, HoldVerb> = {
  approve: "approve",
  reject: "reject",
  cancel: "cancel",
  execute: "execute",
  approveAndExecute: "approve",
};

/** Route segment for each action. */
export const ACTION_SLUG: Record<SheetAction, string> = {
  approve: "approve",
  reject: "reject",
  cancel: "cancel",
  execute: "execute",
  approveAndExecute: "approve-and-execute",
};

export function actionFromSlug(slug: string | undefined): SheetAction | null {
  const hit = (Object.entries(ACTION_SLUG) as [SheetAction, string][]).find(([, s]) => s === slug);
  return hit ? hit[0] : null;
}

/** Why the hold is not offered. Every reason is shown in a neutral block in place of the hold. */
export type Block =
  | { kind: "endpoints" }
  | { kind: "executeCheck" }
  | { kind: "unknown"; title: string; detail: string }
  | { kind: "unsupportedWallet"; title: string; detail: string }
  | { kind: "pendingCorrupt"; title: string; detail: string }
  | { kind: "pendingNetwork"; title: string; detail: string; choice?: { label: string; signature: Sig } }
  | { kind: "pendingPersist"; title: string; detail: string; hasSignedTx: boolean; signature?: Sig }
  | { kind: "signingInOtherTab"; title: string; detail: string }
  | { kind: "refused"; message: string }
  | { kind: "locked"; releaseAt: number }
  | { kind: "closed"; text: string };

export const CLOSED = {
  notVoter: "Your key cannot vote on this squadron. Nothing to sign.",
  notExecutor: "Your key cannot execute for this squadron. Nothing to sign.",
  voted: "You approved. Waiting on 1 more.",
  rejectedAlready: "You rejected this proposal. Nothing to sign.",
  cancelledAlready: "You voted to cancel. Nothing to sign.",
  ended: "Rejected. Nothing moved.",
  executed: "Executed. Nothing to sign.",
  notOpen: "This proposal is not open for votes. Nothing to sign.",
  notApproved: "Only an approved proposal can run or be cancelled. Nothing to sign.",
  stale: "Stale. A settings change replaced this proposal. Nothing to sign.",
  needsLock0: "Approve and execute needs a time lock of 0. Nothing to sign.",
  notLast: "Approve and execute needs your approval to be the last one. Nothing to sign.",
  unknownTitle: "Unknown instruction. Cannot approve or execute.",
  unknownDetail: "This device cannot decode every instruction in this proposal. You can still reject or cancel it.",
  unsupportedWalletTitle: "Wallet cannot sign without sending.",
  unsupportedWalletDetail: "This wallet only supports sign-and-send and cannot be used to approve or execute.",
  unsupportedWalletActionDetail: "This wallet cannot sign transactions without sending them.",
  pendingCorruptTitle: "Saved pending signature could not be read.",
  pendingCorruptDetail: "Another wallet request is blocked while the saved signing record is unreadable. Check again after storage is restored or cleared.",
  pendingPersistPreTitle: "Could not save signing lock to browser storage.",
  pendingPersistPreDetail: "Free browser storage space and try again, or continue in memory-only mode where protection lasts only until reload.",
  pendingPersistPostTitle: "Signed transaction was not sent because browser storage could not save the lock.",
  pendingPersistPostDetail: "Your signed transaction is held in memory. Retry saving to send it, or continue in memory-only mode where protection lasts only until reload.",
  signingInOtherTabTitle: "Signing in another tab",
  signingInOtherTabDetail: "Another tab is currently signing this proposal. Finish there or check again once it completes.",
} as const;

/** True when the verified read contains any undecoded instruction or an unknown-program flag. */
export function hasUnknownInstruction(read: Pick<SigningRead, "actions" | "flags">): boolean {
  return !read.actions.length || read.actions.some((a) => a.kind === "unknown") || read.flags.some((f) => f.code === "UNKNOWN_PROGRAM");
}

/** True for actions that can authorize or trigger vault or settings execution. */
export function isApprovalOrExecute(action: SheetAction): boolean {
  return action === "approve" || action === "approveAndExecute" || action === "execute";
}

export function unknownInstructionBlock(): Extract<Block, { kind: "unknown" }> {
  return { kind: "unknown", title: CLOSED.unknownTitle, detail: CLOSED.unknownDetail };
}

/**
 * The sheet's placard. A sheet the unknown-instruction block stopped names the block, not the verb
 * it cannot sign ("Cannot approve", not "Approve"); reject and cancel keep their own placards.
 */
export const BLOCKED_PLACARD: Record<SheetAction, string> = {
  approve: "Cannot approve",
  reject: VERB_PLACARD.reject,
  cancel: VERB_PLACARD.cancel,
  execute: "Cannot execute",
  approveAndExecute: "Cannot approve or execute",
};

export function sheetPlacard(action: SheetAction, block?: Block): string {
  return block?.kind === "unknown" ? BLOCKED_PLACARD[action] : VERB_PLACARD[action];
}

/**
 * The wording table for a sheet the unknown-instruction block stopped: the unknown action keeps
 * every line but its advice about approving, which the block has already settled.
 */
export const BLOCKED_WORDING: WordingTable = {
  ...WORDING,
  unknown: { ...WORDING.unknown, lines: WORDING.unknown.lines.filter((l) => !/\bapprove\b/i.test(l)) },
};

export function unsupportedWalletBlock(action: SheetAction): Extract<Block, { kind: "unsupportedWallet" }> {
  return {
    kind: "unsupportedWallet",
    title: CLOSED.unsupportedWalletTitle,
    detail: isApprovalOrExecute(action) ? CLOSED.unsupportedWalletDetail : CLOSED.unsupportedWalletActionDetail,
  };
}

export function pendingCorruptBlock(detail?: string): Extract<Block, { kind: "pendingCorrupt" }> {
  return {
    kind: "pendingCorrupt",
    title: CLOSED.pendingCorruptTitle,
    detail: detail ?? CLOSED.pendingCorruptDetail,
  };
}

export function pendingPersistBlock(opts: {
  hasSignedTx: boolean;
  signature?: Sig;
  detail?: string;
}): Extract<Block, { kind: "pendingPersist" }> {
  return {
    kind: "pendingPersist",
    title: opts.hasSignedTx ? CLOSED.pendingPersistPostTitle : CLOSED.pendingPersistPreTitle,
    detail: opts.detail ?? (opts.hasSignedTx ? CLOSED.pendingPersistPostDetail : CLOSED.pendingPersistPreDetail),
    hasSignedTx: opts.hasSignedTx,
    ...(opts.signature ? { signature: opts.signature } : {}),
  };
}

export function signingInOtherTabBlock(detail?: string): Extract<Block, { kind: "signingInOtherTab" }> {
  return {
    kind: "signingInOtherTab",
    title: CLOSED.signingInOtherTabTitle,
    detail: detail ?? CLOSED.signingInOtherTabDetail,
  };
}

function waiting(read: SigningRead): string {
  const more = Math.max(0, read.threshold - read.approved.length);
  return more === 1 ? CLOSED.voted : `You approved. Waiting on ${more} more.`;
}

/** Null when the action is open to `key` now; otherwise what the sheet says instead of the hold. */
export function blockFor(action: SheetAction, read: SigningRead, key: Address, now: number): Block | null {
  const voter = read.voters.includes(key);
  const executor = read.executors.includes(key);
  if (read.status === "executed") return { kind: "closed", text: CLOSED.executed };
  if (read.status === "rejected" || read.status === "cancelled") return { kind: "closed", text: CLOSED.ended };
  if (read.txKind === "batch") {
    if (action !== "cancel" && action !== "reject") {
      return { kind: "closed", text: "Only rejection and cancellation votes are available for batches." };
    }
    const batch = read.batch;
    if (!batch || !batch.size || batch.executed >= batch.size || (action === "reject" && batch.executed !== 0)) {
      return { kind: "closed", text: "No remaining batch items could be confirmed. Refresh the proposal." };
    }
    if (action === "cancel" && voter && read.status === "approved" && !read.cancelled.includes(key) && batch.needsResize) {
      return { kind: "closed", text: "This vote would need extra account space and could charge your wallet rent. OpenSquadron cannot cap that cost. Review it in another Squads client." };
    }
  }
  switch (action) {
    case "approve":
    case "reject": {
      if (!voter) return { kind: "closed", text: CLOSED.notVoter };
      if (read.stale) return { kind: "closed", text: CLOSED.stale };
      if (read.status !== "active") return { kind: "closed", text: read.status === "approved" && read.approved.includes(key) ? waiting(read) : CLOSED.notOpen };
      if (action === "approve" && read.approved.includes(key)) return { kind: "closed", text: waiting(read) };
      if (action === "approve" && hasUnknownInstruction(read)) return unknownInstructionBlock();
      if (action === "reject" && read.rejected.includes(key)) return { kind: "closed", text: CLOSED.rejectedAlready };
      return null;
    }
    case "cancel": {
      if (!voter) return { kind: "closed", text: CLOSED.notVoter };
      if (read.status !== "approved") return { kind: "closed", text: CLOSED.notApproved };
      if (read.cancelled.includes(key)) return { kind: "closed", text: CLOSED.cancelledAlready };
      return null;
    }
    case "execute": {
      if (!executor) return { kind: "closed", text: CLOSED.notExecutor };
      if (read.status !== "approved") return { kind: "closed", text: CLOSED.notApproved };
      if (read.txKind === "config" && read.stale) return { kind: "closed", text: CLOSED.stale };
      if (hasUnknownInstruction(read)) return unknownInstructionBlock();
      const releaseAt = read.statusAt + read.timeLockSec * 1000;
      if (chainTime(read, now) < releaseAt) return { kind: "locked", releaseAt: localTime(read, releaseAt) };
      return null;
    }
    case "approveAndExecute": {
      if (!voter || !executor) return { kind: "closed", text: voter ? CLOSED.notExecutor : CLOSED.notVoter };
      if (read.stale) return { kind: "closed", text: CLOSED.stale };
      if (read.status !== "active") return { kind: "closed", text: CLOSED.notOpen };
      if (read.approved.includes(key)) return { kind: "closed", text: waiting(read) };
      if (hasUnknownInstruction(read)) return unknownInstructionBlock();
      if (read.timeLockSec !== 0) return { kind: "closed", text: CLOSED.needsLock0 };
      if (read.approved.length + 1 < read.threshold) return { kind: "closed", text: CLOSED.notLast };
      return null;
    }
  }
}

/** Chain time now, from the verified Clock and the local time elapsed since it was read. */
export function chainTime(read: SigningRead, now: number): number {
  return read.chainNow + (now - read.readAt);
}

/** A chain instant on the local clock, for countdowns. */
export function localTime(read: SigningRead, chainInstant: number): number {
  return chainInstant - read.chainNow + read.readAt;
}

/** True when approve-and-execute replaces approve: time lock 0 and this approval meets the threshold. */
export function approveRunsNow(read: Pick<SigningRead, "timeLockSec" | "approved" | "threshold" | "executors">, key: Address): boolean {
  return read.timeLockSec === 0 && read.executors.includes(key) && !read.approved.includes(key) && read.approved.length + 1 >= read.threshold;
}

// Set-up work a proposal does around its main action. A System account create is not set-up: it
// can move any amount of SOL out of the vault, so it is never passed over.
const SETUP_KINDS = new Set<DecodedAction["kind"]>(["compute.budget", "token.account.create", "memo", "perp.account"]);
// Kinds that do nothing a signer weighs on their own; every other action counts as "more".
const QUIET_KINDS = new Set<DecodedAction["kind"]>(["compute.budget", "memo"]);

/** The action a proposal is about: the first one that is not set-up work. */
export function mainAction(actions: readonly DecodedAction[]): DecodedAction | undefined {
  return actions.find((a) => !SETUP_KINDS.has(a.kind)) ?? actions[0];
}

/**
 * A decimal with every digit it has, and at least the places the unit is shown with: what is
 * shown is exactly what is signed, never rounded. "1.00009 SOL", "100.009999 USDC".
 */
export function exactFigure(value: string, places: number): string {
  const digits = value.split(".")[1]?.length ?? 0;
  const parts = decimalParts(value, Math.max(places, digits), "towardZero");
  const sign = parts.negative && !parts.zero ? MINUS : "";
  return `${sign}${parts.fraction ? `${parts.whole}.${parts.fraction}` : parts.whole}`;
}

function exactToken(value: string, asset: { mint: string; symbol?: string | undefined; decimals?: number | undefined }): string {
  const unit = assetName({ mint: asset.mint, decimals: asset.decimals ?? -1 });
  return `${exactFigure(value, tokenPlaces(unit, asset.decimals ?? 6))}${NBSP}${unit}`;
}

type ReviewRow = [label: string, value: string];
interface ReviewTerms {
  title: string;
  rows: ReviewRow[];
  multiple?: boolean;
  /** Only one comparable principal or order size. The UI always names its scope. */
  amount?: string;
}

function describeAll(actions: readonly DecodedAction[], lead = mainAction(actions)): string {
  if (!lead) return "No actions";
  const named = actions.filter(a => !QUIET_KINDS.has(a.kind));
  const more = Math.max(0, named.length - 1);
  const title = proposalDescription(lead).title;
  return more === 0 ? title : `${title}, and ${more} more ${more === 1 ? "action" : "actions"}`;
}

function sizeRows(a: Order): ReviewRow[] {
  const rows: ReviewRow[] = [];
  const base = a.market.replace(/-PERP$/, "");
  if (a.sizeBase !== undefined) {
    rows.push(["Position size", `${exactFigure(a.sizeBase, tokenPlaces(base, 9))}${NBSP}${base}${NBSP}${a.side}`]);
  }
  if (a.sizeUsd !== undefined) {
    rows.push(["Position notional", `$${exactFigure(a.sizeUsd, 2)}${NBSP}${a.side}`]);
  }
  return rows;
}

/** The wording table describes one size and shows collateral on opens only.
 * Preserve any other encoded terms on the actual action, including in mixed proposals. */
export function additionalTerms(a: DecodedAction): string[] {
  if (!isOrder(a)) return [];
  const extra: string[] = [];
  if (a.sizeBase !== undefined && a.sizeUsd !== undefined) extra.push("Position size " + sizeRows(a)[0]![1]);
  if (a.kind === "perp.close" && a.collateral) extra.push("Order collateral " + exactToken(a.collateral.amount, a.collateral.asset));
  return extra;
}

/** Label the economic terms of the whole message. Only compare like transfers.
 * A collateral instruction can move the same funds as the next instruction. */
export function reviewTerms(actions: readonly DecodedAction[]): ReviewTerms {
  const { orders, movements, mixed } = venueTerms(actions);
  const grouped = (title: string): ReviewTerms => ({ title, rows: [], multiple: true });
  const order = orders[0], movement = movements[0];
  if (order || movement) {
    const first = order ?? movement!;
    const other = mixed || actions.some(a => a.kind === "perp.account" &&
      (a.op !== "create" || a.venue !== first.venue || a.account !== first.account));
    if (other || orders.length > 1 || !order && movements.length > 1) {
      const count = order ? orders.length : movements.length;
      const item = order ? "position order" : "collateral instruction";
      return grouped(`${count} ${item}${count === 1 ? "" : "s"}${other ? " and other actions" : ""}`);
    }
    if (order) {
      const rows = sizeRows(order);
      const amount = rows[0]?.[1];
      if (order.collateral) rows.push(["Order collateral", exactToken(order.collateral.amount, order.collateral.asset)]);
      // A separate movement funds a venue account and can also back other positions.
      if (movements.length === 1 && !order.collateral) rows.push(movementRow(movement!));
      return {
        title: describeAll(actions, order), rows, ...(amount && !movement ? { amount } : {}),
      };
    }
    const row = movementRow(movement!);
    return { title: describeAll(actions), rows: [row], amount: row[1] };
  }

  const payments = paymentReview(actions);
  const swaps = actions.filter(a => a.kind === "swap");
  const swap = swaps[0];
  if (swap) {
    const other = actions.some(a => a.kind !== "swap" && a.kind !== "token.account.create" && !QUIET_KINDS.has(a.kind));
    if (other || swaps.length > 1) return grouped(`${swaps.length} swap${swaps.length === 1 ? "" : "s"}${other ? " and other actions" : ""}`);
    const sell = exactToken(swap.sellAmount, swap.sell);
    return { title: describeAll(actions), rows: [["Sell", sell], ["Minimum received", exactToken(swap.minBuyAmount, swap.buy)]], amount: sell };
  }
  if (payments) {
    const title = mainAction(actions)?.kind === "transfer" && payments.heading ? payments.heading : describeAll(actions);
    if (!payments.total) return grouped(title);
    const amount = payments.total.display;
    return { title, amount, rows: [[payments.lines.length > 1 ? "Transfer total" : "Amount", amount]] };
  }
  return { title: describeAll(actions), rows: [] };
}

function movementRow(a: Movement): ReviewRow {
  return [a.direction === "deposit" ? "Collateral deposit" : "Collateral withdrawal", exactToken(a.amount, a.asset)];
}

export function summaryOf(actions: readonly DecodedAction[]): string {
  return reviewTerms(actions).title;
}

export function amountOf(actions: readonly DecodedAction[]): string | null {
  return reviewTerms(actions).amount ?? null;
}

/** True when two reads show the same thing: the same bytes, decode, warnings and state. */
export function sameShown(action: SheetAction, a: SigningRead, b: SigningRead): boolean {
  // Reconfirm the review if a vote, the roster or the unlock conditions changed,
  // even when the totals look identical. A regressing slot cannot prove stability.
  if (b.slot < a.slot || a.statusAt !== b.statusAt ||
      JSON.stringify([a.members, a.voters, a.executors]) !== JSON.stringify([b.members, b.voters, b.executors])) return false;
  if ((action === "approve" || action === "approveAndExecute") && JSON.stringify(a.approved) !== JSON.stringify(b.approved)) return false;
  if (action === "reject" && (a.rejectCutoff !== b.rejectCutoff || JSON.stringify(a.rejected) !== JSON.stringify(b.rejected))) return false;
  if ((action === "execute" || action === "cancel") && JSON.stringify(a.cancelled) !== JSON.stringify(b.cancelled)) return false;
  if (a.txKind === "batch" || b.txKind === "batch") {
    if (!a.batch || !b.batch || a.txKind !== b.txKind || a.batch.size !== b.batch.size ||
        a.batch.executed !== b.batch.executed || a.batch.creator !== b.batch.creator ||
        a.batch.needsResize !== b.batch.needsResize) return false;
    const older = a.batch.reviewed, newer = b.batch.reviewed;
    if (!older.match || !newer.match || older.accounts.length !== 3 || newer.accounts.length !== 3 ||
        JSON.stringify(older.endpoints) !== JSON.stringify(newer.endpoints) ||
        older.accounts.some((row, i) => row.address !== newer.accounts[i]!.address ||
          row.dataHash !== newer.accounts[i]!.dataHash || row.slot > newer.accounts[i]!.slot)) return false;
  }
  if (a.txKind === "config" && JSON.stringify([a.configActions, a.initiators]) !==
      JSON.stringify([b.configActions, b.initiators])) return false;
  if ((a.tokenPayments || b.tokenPayments) && isApprovalOrExecute(action)) {
    if (!a.tokenPayments || !b.tokenPayments || a.tokenPayments.digest !== b.tokenPayments.digest ||
        b.tokenPayments.slot < a.tokenPayments.slot ||
        JSON.stringify(a.tokenPayments.lines) !== JSON.stringify(b.tokenPayments.lines)) return false;
  }
  if ((a.swap || b.swap) && action !== "reject" && action !== "cancel") {
    if (!a.swap || !b.swap || a.swap.digest !== b.swap.digest || b.swap.slot < a.swap.slot ||
        JSON.stringify([a.approved, a.rejected, a.cancelled]) !== JSON.stringify([b.approved, b.rejected, b.cancelled])) return false;
  }
  const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);
  return same(a.payload, b.payload) && same(a.transactionAccount, b.transactionAccount) &&
    a.multisig === b.multisig && a.index === b.index && a.txKind === b.txKind && a.vaultIndex === b.vaultIndex &&
    a.status === b.status && a.stale === b.stale && a.threshold === b.threshold && a.timeLockSec === b.timeLockSec &&
    JSON.stringify(a.actions) === JSON.stringify(b.actions) && JSON.stringify(a.flags) === JSON.stringify(b.flags);
}

/** The proposal needs "I read the warning above" before an approval or an execute. Unknown instructions are blocked, never acknowledged. */
export function needsAck(
  action: SheetAction,
  read: Pick<SigningRead, "flags" | "txKind"> & Partial<Pick<SigningRead, "actions">>,
  projection?: Pick<ProposalView, "simulation" | "flags">,
): boolean {
  if (action === "reject" || action === "cancel") return false;
  if (hasUnknownInstruction({ actions: read.actions ?? [], flags: read.flags })) return false;
  const flags: RiskFlag[] = [...read.flags, ...(projection?.flags ?? [])].filter((f) => f.code !== "UNKNOWN_PROGRAM");
  if (flags.some((f) => f.severity === "danger" || f.code === "AGENT_CONFIG_PROPOSAL")) return true;
  if (projection?.simulation?.verdict === "contradicted") return true;
  return read.txKind === "config";
}

/** Long hold for reject and after an acknowledgement. Execute uses the normal hold. */
export function longHold(action: SheetAction, acknowledged: boolean): boolean {
  return action === "reject" || acknowledged;
}

/** True when the proposal settles through a keeper after it runs. */
export function settlesByKeeper(actions: readonly DecodedAction[]): boolean {
  return actions.some((a) => (a.kind === "perp.open" || a.kind === "perp.close") && a.settle === "keeper");
}

/** The settlement reader reports an individual order, never an outcome for a group. */
export function severalOrders(actions: readonly DecodedAction[]): boolean {
  return actions.filter(isOrder).length > 1;
}

export type SignPageReadState = {
  kind: "loading" | "ready" | "stale" | "notFound" | "error";
  autoRecheck: boolean;
  proposalBehind: boolean;
  squadronBehind: boolean;
};

/**
 * Turn S11's proposal and squadron read hooks into a screen state. A lagging endpoint keeps the
 * mounted page (and open sign sheet) visible as stale with automatic re-check, or stays in the
 * loading skeleton before first load, never unmounting into an error or empty screen.
 */
export function classifySignPageReads(input: {
  hasProposal: boolean;
  hasSquadron: boolean;
  proposalError: unknown;
  squadronError: unknown;
}): SignPageReadState {
  const proposalBehind = isEndpointBehindError(input.proposalError);
  const squadronBehind = isEndpointBehindError(input.squadronError);
  const proposalHardError = input.proposalError != null && !proposalBehind;
  const squadronHardError = input.squadronError != null && !squadronBehind;

  if (proposalHardError || squadronHardError) {
    const err = proposalHardError ? input.proposalError : input.squadronError;
    return {
      kind: isNotFoundError(err) ? "notFound" : "error",
      autoRecheck: false,
      proposalBehind,
      squadronBehind,
    };
  }
  if (proposalBehind || squadronBehind) {
    return {
      kind: input.hasProposal && input.hasSquadron ? "stale" : "loading",
      autoRecheck: true,
      proposalBehind,
      squadronBehind,
    };
  }
  if (!input.hasProposal || !input.hasSquadron) {
    return {
      kind: "loading",
      autoRecheck: false,
      proposalBehind: false,
      squadronBehind: false,
    };
  }
  return {
    kind: "ready",
    autoRecheck: false,
    proposalBehind: false,
    squadronBehind: false,
  };
}
