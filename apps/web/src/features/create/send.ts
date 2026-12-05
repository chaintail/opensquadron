/**
 * Local broadcast and confirmation helper for S04 squadron creation.
 *
 * Re-sends the exact same signed wire bytes to BOTH independent endpoints (`maxRetries: 0` on
 * each RPC call; `skipPreflight: true` on re-sends) until the transaction is confirmed, fails on
 * chain, or both independent endpoints agree its blockhash has expired (with a final signature
 * status + derived-multisig recheck on both endpoints). Never re-signs and never mints a second
 * create key while the outcome is undecided.
 */
import type { VersionedTransaction } from "@solana/web3.js";
import type { Address, Rpc, Sig, SignatureStatus } from "@opensquadron/contracts";
import { RpcError } from "@opensquadron/solana";
import type { DeviceRpc, Fee, Prepared } from "./engine.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export const DEFAULT_RESEND_INTERVAL_MS = 2_000;
export const DEFAULT_POLL_INTERVAL_MS = 500;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;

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
  readonly signedB64: string;
  readonly signature: Sig;
  readonly multisig: Address;
  readonly lastValidBlockHeight: number;
  /** When true, checks status/expiry before re-sending (used when resuming an unsettled create). */
  readonly resumeOnly?: boolean;
  readonly resendIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

function encodeBase58(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i]! << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (const byte of bytes) {
    if (byte !== 0) break;
    out += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]!]!;
  return out;
}

/** Extracts the transaction's fee-payer signature (slot 0) in base58 directly from the signed wire tx. */
export function signatureOf(signed: VersionedTransaction): Sig | null {
  const sig = signed.signatures[0];
  if (!sig || sig.length !== 64 || sig.every((b) => b === 0)) return null;
  return encodeBase58(sig);
}

/**
 * True only when an RPC returned a deterministic non-retryable preflight refusal proving the
 * transaction was rejected before entering the network (never timeouts, network drops, HTTP 5xx,
 * "already been processed", or "blockhash not found").
 */
export function isDefinitePreflightRefusal(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  if (e.retryable) return false;
  if (e.code !== -32002 && e.code !== -32003 && e.code !== -32602) return false;
  if (/already\s+been\s+processed/i.test(e.message)) return false;
  if (/blockhash\s+not\s+found/i.test(e.message)) return false;
  return true;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isConfirmedStatus(status: SignatureStatus | null): status is SignatureStatus {
  return (
    status !== null &&
    status.err === null &&
    (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")
  );
}

async function pollStatuses(targets: readonly Rpc[], signature: Sig): Promise<(SignatureStatus | null)[]> {
  const settled = await Promise.allSettled(targets.map((ep) => ep.getSignatureStatuses([signature])));
  return settled.map((r) => (r.status === "fulfilled" ? (r.value[0] ?? null) : null));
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
 * Broadcasts the identical signed creation bytes to both endpoints and polls until confirmed,
 * failed on chain, definitely expired on both endpoints, or timed out (`undecided`).
 */
export async function sendAndConfirmCreate(options: SendCreateOptions): Promise<CreateSendOutcome> {
  const {
    rpc,
    endpoints,
    signedB64,
    signature,
    multisig,
    lastValidBlockHeight,
    resumeOnly = false,
    resendIntervalMs = DEFAULT_RESEND_INTERVAL_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    timeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
    signal,
    now = Date.now,
    sleep = defaultSleep,
  } = options;

  // Development fixture chain (no per-endpoint pair and no checkBlockhashExpiry): single send + confirm.
  if (!endpoints && typeof rpc.checkBlockhashExpiry !== "function") {
    let sig = signature;
    let sends = 0;
    if (!resumeOnly) {
      sig = await rpc.send(signedB64);
      sends = 1;
    }
    const status = await rpc.confirm(sig, { lastValidBlockHeight });
    if (status.err !== null) {
      return { kind: "failed", signature: sig, err: status.err, sends };
    }
    return { kind: "confirmed", signature: sig, status, sends };
  }

  const targets: readonly Rpc[] = endpoints ?? [rpc];
  let sends = 0;
  let lastSentAt = resumeOnly ? -Infinity : now();
  let everSeen = false;
  let seenConfirmed: SignatureStatus | null = null;

  // Initial send to ALL endpoints in parallel with maxRetries: 0.
  if (!resumeOnly) {
    const initial = await Promise.allSettled(
      targets.map((ep) => ep.send(signedB64, { maxRetries: 0 })),
    );
    sends += targets.length;
    lastSentAt = now();
    const allDefiniteRefusal = initial.every(
      (r) => r.status === "rejected" && isDefinitePreflightRefusal(r.reason),
    );
    if (allDefiniteRefusal) {
      const firstReason = initial[0]?.status === "rejected" ? initial[0].reason : null;
      const message = firstReason instanceof Error && firstReason.message ? firstReason.message : "Not sent";
      return { kind: "preflightRefused", message, sends };
    }
  }

  const deadline = now() + timeoutMs;

  while (now() < deadline && !signal?.aborted) {
    // 1. Check signature statuses across all endpoints.
    const statuses = await pollStatuses(targets, signature);
    const failed = statuses.find((s): s is SignatureStatus => s !== null && s.err !== null);
    if (failed) {
      return { kind: "failed", signature, err: failed.err!, sends };
    }
    const confirmedList = statuses.filter(isConfirmedStatus);
    if (confirmedList.length > 0) {
      everSeen = true;
      seenConfirmed = confirmedList[0]!;
      if (confirmedList.length === targets.length) {
        return { kind: "confirmed", signature, status: seenConfirmed, sends };
      }
      // One endpoint confirmed; verify the new multisig account exists on both endpoints.
      if (await multisigExistsVerified(rpc, multisig)) {
        return { kind: "confirmed", signature, status: seenConfirmed, sends };
      }
    } else if (statuses.some((s) => s !== null)) {
      everSeen = true;
    }

    // 2. When never seen on chain yet, check two-endpoint blockhash expiry.
    if (!everSeen && typeof rpc.checkBlockhashExpiry === "function") {
      try {
        const expiry = await rpc.checkBlockhashExpiry(lastValidBlockHeight, { commitment: "confirmed" });
        if (expiry.state === "expired") {
          // Recheck signature status on all endpoints + derived multisig on both before declaring expiry.
          const rechecked = await pollStatuses(targets, signature);
          const reFailed = rechecked.find((s): s is SignatureStatus => s !== null && s.err !== null);
          if (reFailed) {
            return { kind: "failed", signature, err: reFailed.err!, sends };
          }
          const reConfirmed = rechecked.filter(isConfirmedStatus);
          if (reConfirmed.length === targets.length && reConfirmed[0]) {
            return { kind: "confirmed", signature, status: reConfirmed[0], sends };
          }
          if (rechecked.some((s) => s !== null)) {
            everSeen = true;
          } else if (await multisigExistsVerified(rpc, multisig)) {
            return {
              kind: "confirmed",
              signature,
              status: { signature, slot: 0, err: null, confirmationStatus: "confirmed" },
              sends,
            };
          } else {
            return { kind: "expired", signature, blockHeight: expiry.blockHeight, sends };
          }
        }
      } catch {
        // Transient expiry check error keeps polling until endpoints agree or deadline hits.
      }
    }

    // 3. Re-send the IDENTICAL signed bytes to both endpoints while unseen and unexpired.
    if (!everSeen && now() - lastSentAt >= resendIntervalMs) {
      await Promise.allSettled(
        targets.map((ep) => ep.send(signedB64, { skipPreflight: true, maxRetries: 0 })),
      );
      sends += targets.length;
      lastSentAt = now();
    }

    const remaining = deadline - now();
    if (remaining <= 0 || signal?.aborted) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }

  // Final safety check before reporting undecided.
  if (seenConfirmed && (await multisigExistsVerified(rpc, multisig))) {
    return { kind: "confirmed", signature, status: seenConfirmed, sends };
  }
  return { kind: "undecided", signature, message: CREATE_UNDECIDED_MESSAGE, sends };
}
