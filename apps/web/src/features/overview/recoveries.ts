/** Read only the exact pending keys used by this connection and this squadron. */
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { parseReceipt, receiptKey, type Receipt } from "../hedge/engine/receipt.ts";
import { readSubmission, type Submission } from "../send/receipt.ts";
import {
  pendingExecuteStorageKey, pendingExecuteTombstoneStorageKey, pendingStorageKey, pendingTombstoneStorageKey,
  type PersistedPendingRecord,
} from "../sign/pending.ts";
import { EXECUTION_HINTS, proposalNumber, signingReceipts } from "../sign/recovery.ts";

export interface Scope {
  network: Network;
  multisig: string;
  creator: string | null;
}

export type SavedAction =
  | { kind: "change"; key: string; receipt: Submission }
  | { kind: "trade"; key: string; receipt: Receipt }
  | { kind: "sign"; receipt: PersistedPendingRecord };

export const help = {
  storage: "Allow site storage to check saved actions in this browser.",
  legacy: "An older vote or execution has no saved network. Check the original wallet’s activity on the network used before trying again.",
  sign: "A saved vote or execution can’t be verified here. Check the proposal and wallet activity before acting again.",
  change: "A saved squadron change is unreadable. Check the proposal list and wallet activity before proposing another change.",
  trade: "A saved trading receipt is unreadable. Check proposals and positions before trying again.",
  setup: "A Phoenix setup receipt is unreadable. Check wallet activity and the Phoenix account before repeating setup.",
  conflict: "Two saved actions refer to the same transaction. Check wallet activity and the proposal list before trying again.",
} as const;

export type Issue = keyof typeof help;
export interface SavedActions {
  rows: SavedAction[];
  issues: Issue[];
}

export function titleOf(item: SavedAction) {
  if (item.kind === "change") return "Squadron change";
  if (item.kind === "sign") return ({
    approve: "Approval", reject: "Rejection", cancel: "Cancellation vote", execute: "Execution",
    approveAndExecute: "Approval and execution",
  } as const)[item.receipt.action];
  const venue = item.receipt.venue === "jupiter" ? "Jupiter" : "Phoenix";
  const step = { open: "open", close: "close", deposit: "deposit", return: "margin return", register: "setup" };
  return venue + " " + step[item.receipt.step];
}

export function isExecution(item: SavedAction) {
  return item.kind === "sign" && (item.receipt.action === "execute" || item.receipt.action === "approveAndExecute");
}

export function discover(scope: Scope, hints: readonly string[], watched = new Set<string>()): SavedActions {
  const { multisig, creator, network } = scope;
  if (!isAddress(multisig) || (network !== "mainnet-beta" && network !== "devnet")) return { rows: [], issues: [] };
  const issues = new Set<Issue>();
  const entries: SavedAction[] = [];
  if (creator && isAddress(creator)) {
    // Same key as members-change/ReceiptStatus, without loading its proposal engine.
    const key = `opensquadron.members.pending.v1:${network}:${multisig}:${creator}`;
    watched.add(key);
    const change = readSubmission(key);
    if (change.kind === "pending") entries.push({ kind: "change", key, receipt: change.receipt });
    if (change.kind === "invalid") issues.add("change");
    if (change.kind === "unavailable") issues.add("storage");

    watched.add(pendingStorageKey(multisig, creator));
    watched.add(pendingTombstoneStorageKey(multisig, creator));
    const indexes = new Set(hints.slice(0, EXECUTION_HINTS).filter(proposalNumber));
    const signing = signingReceipts({ multisig, signer: creator, network }, [...indexes]);
    for (const receipt of signing.records) {
      if (receipt.action === "approveAndExecute") indexes.add(receipt.index);
      entries.push({ kind: "sign", receipt });
    }
    for (const index of indexes) {
      watched.add(pendingExecuteStorageKey(multisig, index));
      watched.add(pendingExecuteTombstoneStorageKey(multisig, index));
    }
    if (signing.damaged) issues.add("sign");
    if (signing.legacy) issues.add("legacy");
    if (signing.unavailable) issues.add("storage");
  }
  if (network === "mainnet-beta") {
    for (const setup of [false, true]) {
      const key = receiptKey(multisig, setup);
      watched.add(key);
      try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) continue;
        const receipt = parseReceipt(raw, key);
        if (receipt) entries.push({ kind: "trade", key, receipt });
        else issues.add(setup ? "setup" : "trade");
      } catch { issues.add("storage"); }
    }
  }
  const rows = entries.filter(({ receipt }) => {
    if (!entries.some(other => other.receipt !== receipt && other.receipt.signature === receipt.signature)) return true;
    issues.add("conflict");
    return false;
  });
  return { rows, issues: [...issues] };
}
