/** Status-only. No signing sheet, wallet, signed message, resend option or send client. */
import { verifySigningNetwork } from "../../app/cluster.ts";
import { endpointPair, type Settings } from "../../app/settings.ts";
import { createBroadcaster, createBroadcastPair } from "../../data/live/broadcast.ts";
import { terminalFor } from "../send/settlement.ts";
import { defaultPendingStore, sameSavedReceipt, type PersistedPendingRecord } from "./pending.ts";
import { signingReceipts, type RecoveryScope } from "./recovery.ts";

export interface StatusSession {
  readonly settings: Settings;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
}

/** For a receipt whose network and owner have already been checked. Check history
 * immediately and once more at the timeout boundary, without a background poll. */
export async function readSignatureStatus(
  { settings, current, signal }: StatusSession,
  { signature, lastValidBlockHeight }: Pick<PersistedPendingRecord, "signature" | "lastValidBlockHeight">,
) {
  const endpoints = endpointPair(settings);
  if (!endpoints.ok || signal.aborted || !current()) throw new Error("Status check unavailable.");
  const pair = createBroadcastPair(endpoints.pair, {
    fetch: (url, options) => {
      if (signal.aborted || !current()) throw new Error("Status check interrupted.");
      return globalThis.fetch(url, options);
    },
  });
  return createBroadcaster({
    statusReaders: pair.endpoints,
    checkBlockhashExpiry: pair.checkBlockhashExpiry,
    confirmTimeoutMs: 0,
  }).decide(signature, lastValidBlockHeight, { signal });
}

export type CheckResult = "confirmed" | "failed" | "expired" | "pending" | "changed" | "busy" | "network" | "storage";

export async function checkSavedAction(
  scope: RecoveryScope, expected: PersistedPendingRecord, session: StatusSession, store = defaultPendingStore,
): Promise<CheckResult> {
  const receipt = { ...expected };
  const { settings, signal } = session;
  const { multisig, signer, network } = scope;
  const { index, action, signature } = receipt;
  const current = () => !signal.aborted && session.current() &&
    settings.network === network && receipt.network === network && receipt.multisig === multisig && receipt.signer === signer &&
    signingReceipts(scope, [index], store).records.some(r => sameSavedReceipt(r, receipt));
  try {
    if (!current()) return "changed";
    if (!store.canRecover(receipt) || await store.isLockedElsewhere(multisig, index, action, signer)) return "busy";
    if (!current()) return "changed";
    await verifySigningNetwork(settings);
    if (!current()) return "changed";
    const result = await readSignatureStatus({ settings, signal, current }, receipt);
    if (!current()) return "changed";
    const decision = result.state;
    if ((decision !== "confirmed" && decision !== "failed" && decision !== "expired") ||
      !terminalFor(result, signature, true)) return "pending";
    await verifySigningNetwork(settings);
    if (!current()) return "changed";
    const lock = await store.withCrossTabLock(multisig, index, action, signer, {}, async owned => {
      if (!owned() || !current()) return "changed" as const;
      if (!store.canRecover(receipt)) return "busy" as const;
      return store.retireRecovered(receipt, decision) ? decision : "storage" as const;
    });
    if (lock.status === "acquired") return lock.value;
    return lock.status === "contended" ? "busy" : "storage";
  } catch { return current() ? "network" : "changed"; }
}
