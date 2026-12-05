/**
 * Thin S04 squadron-creation caller over the shared web broadcaster (`data/live/broadcast.ts`).
 *
 * Adds the derived-multisig two-endpoint landing check (`multisigExistsVerified`) and maps
 * `BroadcastResult` to `CreateSendOutcome`. Never re-signs and never mints a second create key
 * while the outcome is undecided.
 */
import type { VersionedTransaction } from "@solana/web3.js";
import type { Address, Rpc, Sig, SignatureStatus } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import {
  BROADCAST_CONFIRM_TIMEOUT_MS,
  BROADCAST_RESEND_INTERVAL_MS,
  broadcastTransaction,
  extractSignature,
  isDefinitePreflightRefusal,
} from "../../data/live/broadcast.ts";
import type { DeviceRpc, Fee, Prepared } from "./engine.ts";

export { isDefinitePreflightRefusal };

export const DEFAULT_RESEND_INTERVAL_MS = BROADCAST_RESEND_INTERVAL_MS;
export const DEFAULT_POLL_INTERVAL_MS = 500;
export const DEFAULT_CONFIRM_TIMEOUT_MS = BROADCAST_CONFIRM_TIMEOUT_MS;

export const CREATE_EXPIRED_MESSAGE = "The transaction expired before it landed. Try again.";
export const CREATE_UNDECIDED_MESSAGE =
  "Could not confirm whether the squadron landed yet. Try again to check status before creating another.";

/** An already-signed creation transaction held until confirmed, failed, or proven expired. */
export interface PendingCreate {
  readonly value: Prepared;
  readonly fee: Fee;
  readonly signedB64: string;
  readonly signature: Sig;
}

export type CreateSendOutcome =
  | { readonly kind: "confirmed"; readonly signature: Sig; readonly status: SignatureStatus; readonly sends: number }
  | { readonly kind: "failed"; readonly signature: Sig; readonly err: string; readonly sends: number }
  | { readonly kind: "expired"; readonly signature: Sig; readonly blockHeight: number; readonly sends: number }
  | { readonly kind: "preflightRefused"; readonly message: string; readonly sends: number }
  | { readonly kind: "undecided"; readonly signature: Sig; readonly message: string; readonly sends: number };

export interface SendCreateOptions {
  readonly rpc: DeviceRpc;
  /** Per-endpoint single-target RPC clients (one per endpoint of the signing pair). */
  readonly endpoints?: readonly [Rpc, Rpc];
  /** Optional single-attempt two-endpoint expiry checker; defaults to `rpc.checkBlockhashExpiry`. */
  readonly checkBlockhashExpiry?: (lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>;
  readonly signedB64: string;
  readonly signature: Sig;
  readonly multisig: Address;
  readonly lastValidBlockHeight: number;
  /** When true, watches the existing signature without sending again (used when resuming an unsettled create). */
  readonly resumeOnly?: boolean;
  readonly resendIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Extracts the transaction's fee-payer signature (slot 0) in base58 directly from the signed wire tx. */
export function signatureOf(signed: VersionedTransaction): Sig | null {
  return extractSignature(signed.serialize());
}

async function multisigExistsVerified(rpc: DeviceRpc, multisig: Address): Promise<boolean> {
  try {
    const res = await rpc.readVerified([multisig], { commitment: "confirmed" });
    return res.read.match && res.accounts[0] !== null;
  } catch {
    return false;
  }
}

/**
 * Broadcasts the identical signed creation bytes through the shared broadcaster until confirmed,
 * failed on chain, definitely expired on both endpoints, or timed out (`undecided`).
 */
export async function sendAndConfirmCreate(options: SendCreateOptions): Promise<CreateSendOutcome> {
  const {
    rpc,
    endpoints,
    checkBlockhashExpiry,
    signedB64,
    signature,
    multisig,
    lastValidBlockHeight,
    resumeOnly = false,
    resendIntervalMs = DEFAULT_RESEND_INTERVAL_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
    signal,
    now,
    sleep,
  } = options;

  const result = await broadcastTransaction({
    rpc,
    ...(endpoints ? { endpoints } : {}),
    ...(checkBlockhashExpiry ? { checkBlockhashExpiry } : {}),
    signed: signedB64,
    ...(signature ? { signature } : {}),
    lastValidBlockHeight,
    resumeOnly,
    resendIntervalMs,
    ...(endpoints || checkBlockhashExpiry || typeof rpc.checkBlockhashExpiry === "function"
      ? { pollIntervalMs, confirmTimeoutMs: timeoutMs }
      : {}),
    verifyLanded: () => multisigExistsVerified(rpc, multisig),
    ...(signal ? { signal } : {}),
    ...(now ? { now } : {}),
    ...(sleep ? { sleep: (ms) => sleep(ms) } : {}),
  });

  switch (result.state) {
    case "confirmed":
      return { kind: "confirmed", signature: result.signature, status: result.status, sends: result.stats.sends };
    case "failed":
      return { kind: "failed", signature: result.signature, err: result.err, sends: result.stats.sends };
    case "expired":
      return {
        kind: "expired",
        signature: result.signature,
        blockHeight: result.blockHeight ?? lastValidBlockHeight,
        sends: result.stats.sends,
      };
    case "notSent":
      return { kind: "preflightRefused", message: result.message, sends: result.stats.sends };
    case "undecided":
      return { kind: "undecided", signature: result.signature, message: CREATE_UNDECIDED_MESSAGE, sends: result.stats.sends };
    case "cancelled":
      return { kind: "undecided", signature: result.signature ?? signature, message: CREATE_UNDECIDED_MESSAGE, sends: result.stats.sends };
  }
}
