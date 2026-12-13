/** Loaded on a deliberate status check. The only possible writes are through
 * the existing exact-receipt settlement handlers. No wallet or route fallback. */
import { endpointPair } from "../../app/settings.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import { checkReceipt, clearReceipt, withReceiptLock } from "../hedge/engine/receipt.ts";
import { ReceiptError, settleReceipt } from "../send/settlement.ts";
import { checkSavedAction, readSignatureStatus, type CheckResult, type StatusSession } from "../sign/reconcile.ts";
import { discover, type SavedAction, type Scope } from "./recoveries.ts";

function matches(a: SavedAction, b: SavedAction): boolean {
  if (a.kind === "sign" || b.kind === "sign") return false; // The sign store checks both buckets itself.
  return a.kind === b.kind && a.key === b.key && a.receipt.index === b.receipt.index &&
    a.receipt.signature === b.receipt.signature && a.receipt.lastValidBlockHeight === b.receipt.lastValidBlockHeight &&
    (a.kind !== "trade" || b.kind === "trade" && a.receipt.step === b.receipt.step && a.receipt.venue === b.receipt.venue);
}

export async function checkSaved(scope: Scope, item: SavedAction, session: StatusSession): Promise<CheckResult> {
  const { settings, signal } = session;
  const pair = endpointPair(settings);
  if (!pair.ok) return "network";
  const active = () => !signal.aborted && session.current() && scope.network === settings.network;
  if (!active()) return "changed";
  if (item.kind === "sign") {
    if (!scope.creator) return "changed";
    return checkSavedAction({ ...scope, signer: scope.creator }, item.receipt, session);
  }
  const current = () => active() && discover(scope, [item.receipt.index]).rows.some(row => matches(row, item));
  if (!current()) return "changed";
  try {
    if (item.kind === "change") {
      const result = await settleReceipt({
        key: item.key, receipt: item.receipt, settings, current, resumeOnly: true,
        broadcast: () => readSignatureStatus({ settings, current, signal }, item.receipt),
      });
      return result.state === "confirmed" || result.state === "failed" || result.state === "expired"
        ? result.state : "pending";
    }
    const clients = createBroadcastPair(pair.pair, {
      fetch: (url, options) => {
        if (!current()) throw new Error("Status check interrupted.");
        return globalThis.fetch(url, options);
      },
    });
    return await withReceiptLock<CheckResult>(item.key, async () => {
      const state = await checkReceipt({ rpc: () => clients.endpoints[0], broadcastPair: () => clients },
        item.receipt, { settings, current, signal });
      if (!current()) return "changed";
      if (state !== "confirmed" && state !== "failed" && state !== "expired") return "pending";
      return clearReceipt(item.key, item.receipt) ? state : "storage";
    }, item.receipt);
  } catch (error) {
    if (!current()) return "changed";
    return error instanceof ReceiptError ? "busy" : "network";
  }
}
