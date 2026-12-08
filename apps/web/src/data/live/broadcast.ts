/**
 * Shared browser transaction broadcaster for every signing flow in `apps/web`.
 *
 * Lives under `apps/web/src/data/live/` alongside the other shared browser-safe chain helpers
 * (`verified.ts`, `metadata.ts`, `venueDecode.ts`, `runtime.ts`) so every feature imports one
 * broadcaster with no cross-feature coupling.
 *
 * Rule:
 * - First round sends signed bytes (`maxRetries: 0`) to primary and, when supported, secondary.
 * - Unanimous definite preflight refusal (or primary refusal when secondary refuses `sendTransaction`)
 *   reports `notSent` at once with zero re-sends. Transient/ambiguous errors (timeouts, HTTP 5xx,
 *   `AlreadyProcessed`, `Blockhash not found`) never report `notSent`; polling and re-sends decide.
 * - While unseen and unexpired, re-sends the IDENTICAL signed wire bytes every 2 s (`maxRetries: 0`,
 *   `skipPreflight: true` on re-sends) to primary and, unless it refused `sendTransaction`, secondary.
 *   Re-send errors after the first round are ignored and counted. Never re-signs.
 * - Stops at once on two-endpoint confirmation, two-endpoint on-chain failure, cancellation via
 *   `AbortSignal`, or two-endpoint blockhash expiry (rechecking signature history on both endpoints
 *   after `blockHeight > lastValidBlockHeight`).
 * - At the 120 s confirmation cap, performs a final status and expiry check before returning
 *   `undecided`.
 */
import type { ReadOptions, Rpc, SendOptions, Sig, SignatureStatus } from "@opensquadron/contracts";
import { forgetSharedReads, isTransactionExpiredError, RpcError, SolanaRpc } from "@opensquadron/solana";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { errorMessage as personMessage } from "../../app/readError.ts";

/** Bounded interval between re-sends of identical signed transaction bytes (2 s). */
export const BROADCAST_RESEND_INTERVAL_MS = 2_000;

/** Default confirmation ceiling across both endpoints (120 s). */
export const BROADCAST_CONFIRM_TIMEOUT_MS = 120_000;

/** Default poll interval for live two-endpoint signature status checks (2 s). */
export const BROADCAST_POLL_INTERVAL_MS = 2_000;

/** Default interval between live two-endpoint block-height expiry checks (4 s). */
export const BROADCAST_EXPIRY_POLL_INTERVAL_MS = 4_000;

/** Per-request timeout for live broadcast and status/expiry checks (8 s). */
export const BROADCAST_RPC_TIMEOUT_MS = 8_000;

/** Maximum block-height or slot gap allowed between both endpoints when agreeing on expiry. */
export const MAX_EXPIRY_HEIGHT_GAP = 150;

export const BROADCAST_EXPIRED_MESSAGE = "The transaction expired before it landed. You can try again.";
export const BROADCAST_UNDECIDED_MESSAGE =
  "Could not confirm this transaction on both endpoints yet. Check status before trying again.";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export interface BroadcastStats {
  /** Total individual endpoint send attempts (first round plus re-sends). */
  sends: number;
  /** Number of re-send rounds attempted while awaiting confirmation (after the first round). */
  resendRounds: number;
  /** Number of individual endpoint re-send attempts accepted after the first round. */
  resendAccepted: number;
  /** Number of re-send errors ignored after the first round (counted, never shown). */
  resendErrors: number;
  /** True when the secondary endpoint refused `sendTransaction` as unsupported and was skipped thereafter. */
  secondaryUnsupported: boolean;
}

export type BroadcastResult =
  | { readonly state: "confirmed"; readonly signature: Sig; readonly status: SignatureStatus; readonly stats: BroadcastStats }
  | { readonly state: "failed"; readonly signature: Sig; readonly status: SignatureStatus; readonly err: string; readonly stats: BroadcastStats }
  | { readonly state: "notSent"; readonly message: string; readonly error: unknown; readonly stats: BroadcastStats }
  | { readonly state: "expired"; readonly signature: Sig; readonly blockHeight?: number; readonly slot?: number; readonly stats: BroadcastStats }
  | { readonly state: "undecided"; readonly signature: Sig; readonly message: string; readonly stats: BroadcastStats }
  | { readonly state: "cancelled"; readonly signature?: Sig; readonly stats: BroadcastStats };

export type EndpointDecision =
  | { readonly state: "confirmed"; readonly status: SignatureStatus }
  | { readonly state: "failed"; readonly status: SignatureStatus }
  | { readonly state: "expired"; readonly blockHeight?: number; readonly slot?: number }
  | { readonly state: "undecided"; readonly message: string };

/** Single-attempt per-endpoint clients built from a validated two-endpoint pair. */
export interface BroadcastPairClients {
  readonly endpoints: readonly [Rpc, Rpc];
  readonly checkBlockhashExpiry: (lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>;
}

/**
 * Constructs single-attempt clients (`retries: 0`, bounded timeout) for a two-endpoint pair so the
 * broadcaster controls re-sending and two-endpoint expiry polling directly.
 */
export function createBroadcastPair(
  pair: readonly [string, string],
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): BroadcastPairClients {
  const timeoutMs = options.timeoutMs ?? BROADCAST_RPC_TIMEOUT_MS;
  const transport = {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    retries: 0,
    timeoutMs,
  };
  const endpoints = [
    new SolanaRpc([pair[0]], transport),
    new SolanaRpc([pair[1]], transport),
  ] as const;
  const expiryRpc = new SolanaRpc([pair[0], pair[1]], transport);
  return {
    endpoints,
    checkBlockhashExpiry: (lastValidBlockHeight) =>
      expiryRpc.checkBlockhashExpiry(lastValidBlockHeight, { commitment: "confirmed" }),
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out);
}

export function base64ToBytes(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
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

/**
 * Extracts the base58 fee-payer signature (slot 0) from serialized signed wire transaction bytes
 * (raw `Uint8Array` or base64). Returns `null` when malformed or when slot 0 is all zeros.
 */
export function extractSignature(signed: Uint8Array | string): Sig | null {
  let wire: Uint8Array;
  try {
    wire = typeof signed === "string" ? base64ToBytes(signed) : signed;
  } catch {
    return null;
  }
  if (wire.length < 66) return null;
  // Compact-u16 signature count.
  let count = 0;
  let shift = 0;
  let offset = 0;
  for (;;) {
    const b = wire[offset++];
    if (b === undefined || shift > 14) return null;
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  if (count < 1 || wire.length < offset + count * 64 + 1) return null;
  const sig = wire.subarray(offset, offset + 64);
  if (sig.every((b) => b === 0)) return null;
  return encodeBase58(sig);
}

/** True when an endpoint indicates it does not accept `sendTransaction` at all. */
export function isSendMethodUnsupported(e: unknown): boolean {
  if (e instanceof RpcError && e.code === -32601) return true;
  const status = (e as { status?: unknown } | null)?.status;
  if (typeof status === "number" && (status === 401 || status === 403 || status === 405)) return true;
  if (
    e instanceof Error &&
    /method not (?:found|allowed)|sendTransaction.*(?:disabled|not supported|forbidden|refused)/i.test(e.message)
  ) {
    return true;
  }
  return false;
}

/**
 * True only when an RPC returned an explicit non-retryable preflight/validation JSON-RPC error
 * proving the transaction was refused before broadcast (never timeouts, network drops, HTTP 5xx,
 * "already been processed", or "blockhash not found").
 */
export function isDefinitePreflightRefusal(e: unknown): boolean {
  if (!(e instanceof RpcError)) return false;
  if (e.retryable) return false;
  if (e.code !== -32002 && e.code !== -32003 && e.code !== -32602 && e.code !== -32601) return false;
  if (/already\s+been\s+processed/i.test(e.message)) return false;
  if (/blockhash\s+not\s+found/i.test(e.message)) return false;
  return true;
}

function errorMessage(e: unknown): string {
  return personMessage(e);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function classifySingleStatus(status: SignatureStatus | null): "confirmed" | "failed" | "pending" | "missing" {
  if (status === null) return "missing";
  if (status.err !== null) return "failed";
  if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") return "confirmed";
  return "pending";
}

type ConfirmableRpc = Rpc & {
  confirm(signature: Sig, o?: { lastValidBlockHeight?: number; timeoutMs?: number; pollIntervalMs?: number }): Promise<SignatureStatus>;
};

type ExpiryCheckingRpc = Rpc & {
  checkBlockhashExpiry(lastValidBlockHeight: number, o?: ReadOptions): Promise<BlockhashExpiryDecision>;
};

function isConfirmable(rpc: Rpc): rpc is ConfirmableRpc {
  return typeof (rpc as Partial<ConfirmableRpc>).confirm === "function";
}

function hasExpiryCheck(rpc: Rpc): rpc is ExpiryCheckingRpc {
  return typeof (rpc as Partial<ExpiryCheckingRpc>).checkBlockhashExpiry === "function";
}

/**
 * Combines signature-status decisions from both independent endpoints; any disagreement,
 * implausible height/slot, or undecided side stays undecided.
 */
export function combineEndpointDecisions(a: EndpointDecision, b: EndpointDecision): EndpointDecision {
  if (a.state === "confirmed" && b.state === "confirmed") return a;
  if (a.state === "failed" && b.state === "failed") return a;
  if (a.state === "expired" && b.state === "expired") {
    if (a.blockHeight !== undefined || b.blockHeight !== undefined) {
      if (
        !Number.isSafeInteger(a.blockHeight) ||
        !Number.isSafeInteger(b.blockHeight) ||
        (a.blockHeight as number) < 0 ||
        (b.blockHeight as number) < 0
      ) {
        return { state: "undecided", message: "Could not verify block height on both endpoints. Check status before trying again." };
      }
      if (Math.abs((a.blockHeight as number) - (b.blockHeight as number)) > MAX_EXPIRY_HEIGHT_GAP) {
        return { state: "undecided", message: "The two endpoints disagree on the current block height. Check status before trying again." };
      }
    }
    if (a.slot !== undefined || b.slot !== undefined) {
      if (
        !Number.isSafeInteger(a.slot) ||
        !Number.isSafeInteger(b.slot) ||
        (a.slot as number) < 0 ||
        (b.slot as number) < 0
      ) {
        return { state: "undecided", message: "Could not verify current slot on both endpoints. Check status before trying again." };
      }
      if (Math.abs((a.slot as number) - (b.slot as number)) > MAX_EXPIRY_HEIGHT_GAP) {
        return { state: "undecided", message: "The two endpoints disagree on the current slot. Check status before trying again." };
      }
      if (
        ((a.slot as number) > 0 && a.blockHeight !== undefined && a.blockHeight >= (a.slot as number)) ||
        ((b.slot as number) > 0 && b.blockHeight !== undefined && b.blockHeight >= (b.slot as number))
      ) {
        return { state: "undecided", message: "Reported block height is not plausible for the current slot. Check status before trying again." };
      }
    }
    return {
      state: "expired",
      ...(a.blockHeight !== undefined && b.blockHeight !== undefined ? { blockHeight: Math.min(a.blockHeight, b.blockHeight) } : {}),
      ...(a.slot !== undefined && b.slot !== undefined ? { slot: Math.min(a.slot, b.slot) } : {}),
    };
  }
  if (a.state !== "undecided" && b.state !== "undecided") {
    return { state: "undecided", message: "The two endpoints disagree on this transaction's status. Check again before taking action." };
  }
  return { state: "undecided", message: BROADCAST_UNDECIDED_MESSAGE };
}

export interface BroadcasterConfig {
  /** Primary and secondary endpoint clients (used for broadcast and two-endpoint status polling). */
  readonly endpoints?: readonly [Rpc, Rpc];
  /** Combined RPC client (used for `checkBlockhashExpiry` or as single-client fallback when `endpoints` is absent). */
  readonly rpc?: Rpc;
  /** Optional dedicated per-endpoint status readers; defaults to `endpoints`. */
  readonly statusReaders?: readonly [Rpc, Rpc];
  /** Two-endpoint blockhash expiry checker; defaults to `rpc.checkBlockhashExpiry` when present. */
  readonly checkBlockhashExpiry?: (lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>;
  /** Optional custom primary send transport; defaults to `(b, o) => primary.send(b, o)`. */
  readonly sendPrimary?: (signedB64: string, options?: SendOptions) => Promise<Sig>;
  /** Optional custom secondary send transport; defaults to `(b, o) => secondary.send(b, o)`. */
  readonly sendSecondary?: (signedB64: string, options?: SendOptions) => Promise<Sig>;
  /** Optional confirmation override for single-client callers. */
  readonly confirm?: (signature: Sig, lastValidBlockHeight: number) => Promise<SignatureStatus>;
  /** Optional verified on-chain landing check (e.g. derived multisig PDA exists on both endpoints). */
  readonly verifyLanded?: () => Promise<boolean>;
  /** Interval between re-sends of identical signed bytes. Defaults to 2 s. */
  readonly resendIntervalMs?: number;
  /** Interval between status polls. Defaults to 2 s. */
  readonly pollIntervalMs?: number;
  /** Interval between two-endpoint expiry checks. Defaults to 4 s (or `pollIntervalMs * 2` when `pollIntervalMs` is set). */
  readonly expiryPollIntervalMs?: number;
  /** Confirmation ceiling before final check and `undecided`. Defaults to 120 s. */
  readonly confirmTimeoutMs?: number;
  /** Whether re-send rounds after the first round pass `skipPreflight: true`. Defaults to `true`. */
  readonly skipPreflightOnResend?: boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface FirstRoundResult {
  readonly accepted: boolean;
  readonly signature?: Sig;
  readonly definiteRefusal?: boolean;
  readonly error?: unknown;
  readonly message?: string;
  readonly sends: number;
  readonly secondaryUnsupported: boolean;
}

export interface DecideOptions {
  /** Identical signed wire bytes (raw or base64) to re-send every `resendIntervalMs` until decided. Omit to watch only. */
  readonly signed?: Uint8Array | string;
  /** Initial send count from round 0, folded into `stats.sends`. */
  readonly initialSends?: number;
  /** Cancellation signal (e.g. sheet closed or component unmounted). */
  readonly signal?: AbortSignal;
  /** Optional verified on-chain landing check override. */
  readonly verifyLanded?: () => Promise<boolean>;
}

export interface Broadcaster {
  /** Runs only the initial broadcast round (primary + secondary when supported). */
  sendFirstRound(signed: Uint8Array | string): Promise<FirstRoundResult>;
  /** Polls both endpoints (with optional bounded re-sending of `options.signed`) until decided or cancelled. */
  decide(signature: Sig, lastValidBlockHeight: number, options?: DecideOptions): Promise<BroadcastResult>;
}

function normalizeSignedB64(signed: Uint8Array | string): string {
  return typeof signed === "string" ? signed : bytesToBase64(signed);
}

/**
 * Creates a broadcaster instance sharing `secondaryUnsupported` discovery across the initial
 * broadcast round and any subsequent bounded re-send rounds.
 */
export function createBroadcaster(config: BroadcasterConfig): Broadcaster {
  const {
    endpoints,
    rpc,
    statusReaders,
    checkBlockhashExpiry,
    sendPrimary,
    sendSecondary,
    confirm,
    verifyLanded: defaultVerifyLanded,
    resendIntervalMs = BROADCAST_RESEND_INTERVAL_MS,
    pollIntervalMs = BROADCAST_POLL_INTERVAL_MS,
    expiryPollIntervalMs = config.pollIntervalMs !== undefined ? config.pollIntervalMs * 2 : BROADCAST_EXPIRY_POLL_INTERVAL_MS,
    confirmTimeoutMs = BROADCAST_CONFIRM_TIMEOUT_MS,
    skipPreflightOnResend = true,
    now = Date.now,
    sleep,
  } = config;

  const primaryClient = endpoints?.[0] ?? rpc;
  const secondaryClient = endpoints?.[1];
  const primarySender: ((signedB64: string, options?: SendOptions) => Promise<Sig>) | null =
    sendPrimary ?? (primaryClient ? (signedB64, o) => primaryClient.send(signedB64, o) : null);
  const secondarySender: ((signedB64: string, options?: SendOptions) => Promise<Sig>) | null =
    sendSecondary ?? (secondaryClient ? (signedB64, o) => secondaryClient.send(signedB64, o) : null);

  const pairReaders: readonly [Rpc, Rpc] | undefined = statusReaders ?? endpoints;
  const expiryChecker: ((lastValidBlockHeight: number) => Promise<BlockhashExpiryDecision>) | null =
    checkBlockhashExpiry ?? (rpc && hasExpiryCheck(rpc) ? (lvbh) => rpc.checkBlockhashExpiry(lvbh, { commitment: "confirmed" }) : null);

  let secondaryUnsupported = false;

  const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
    sleep ? sleep(ms, signal) : abortableSleep(ms, signal);

  async function sendFirstRound(signed: Uint8Array | string): Promise<FirstRoundResult> {
    if (!primarySender) {
      const err = new Error("No RPC endpoint configured for broadcast.");
      return { accepted: false, definiteRefusal: true, error: err, message: err.message, sends: 0, secondaryUnsupported };
    }
    const signedB64 = normalizeSignedB64(signed);
    const firstOpts: SendOptions = { maxRetries: 0 };

    if (!secondarySender || secondaryUnsupported) {
      try {
        const signature = await primarySender(signedB64, firstOpts);
        return { accepted: true, signature, sends: 1, secondaryUnsupported };
      } catch (e) {
        const definite = isDefinitePreflightRefusal(e) || isSendMethodUnsupported(e);
        return { accepted: false, definiteRefusal: definite, error: e, message: errorMessage(e), sends: 1, secondaryUnsupported };
      }
    }

    const [primaryRes, secondaryRes] = await Promise.allSettled([
      primarySender(signedB64, firstOpts),
      secondarySender(signedB64, firstOpts),
    ]);
    if (secondaryRes.status === "rejected" && isSendMethodUnsupported(secondaryRes.reason)) {
      secondaryUnsupported = true;
    }
    if (primaryRes.status === "fulfilled") {
      return { accepted: true, signature: primaryRes.value, sends: 2, secondaryUnsupported };
    }
    if (secondaryRes.status === "fulfilled") {
      return { accepted: true, signature: secondaryRes.value, sends: 2, secondaryUnsupported };
    }

    const primaryErr = primaryRes.reason;
    const secondaryErr = secondaryRes.reason;
    const primaryDefinite = isDefinitePreflightRefusal(primaryErr) || isSendMethodUnsupported(primaryErr);
    const secondaryDefinite = isDefinitePreflightRefusal(secondaryErr) || isSendMethodUnsupported(secondaryErr);

    if (primaryDefinite && secondaryDefinite) {
      const chosen =
        isDefinitePreflightRefusal(primaryErr) && !(primaryErr instanceof RpcError && primaryErr.code === -32601)
          ? primaryErr
          : isDefinitePreflightRefusal(secondaryErr) && !(secondaryErr instanceof RpcError && secondaryErr.code === -32601)
            ? secondaryErr
            : primaryErr;
      return {
        accepted: false,
        definiteRefusal: true,
        error: chosen,
        message: errorMessage(chosen),
        sends: 2,
        secondaryUnsupported,
      };
    }

    const ambiguous = !primaryDefinite ? primaryErr : secondaryErr;
    return {
      accepted: false,
      definiteRefusal: false,
      error: ambiguous,
      message: errorMessage(ambiguous),
      sends: 2,
      secondaryUnsupported,
    };
  }

  async function verifyExpiredPlausibility(
    reader: Rpc,
    signature: Sig,
    lastValidBlockHeight: number,
    error: { signature: Sig; lastValidBlockHeight: number; blockHeight: number },
  ): Promise<EndpointDecision> {
    if (
      error.signature !== signature ||
      error.lastValidBlockHeight !== lastValidBlockHeight ||
      !Number.isSafeInteger(error.blockHeight) ||
      error.blockHeight <= lastValidBlockHeight
    ) {
      return { state: "undecided", message: "Reported expiry could not be verified. Check status before trying again." };
    }
    let latest;
    try {
      latest = await reader.getLatestBlockhash();
    } catch {
      return { state: "undecided", message: "Could not verify current slot for expiry. Check status before trying again." };
    }
    if (!Number.isSafeInteger(latest.slot) || latest.slot < 0) {
      return { state: "undecided", message: "Could not verify current slot for expiry. Check status before trying again." };
    }
    if (latest.slot > 0 && error.blockHeight >= latest.slot) {
      return { state: "undecided", message: "Reported block height is not plausible for the current slot. Check status before trying again." };
    }
    return { state: "expired", blockHeight: error.blockHeight, slot: latest.slot };
  }

  function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (!signal) return promise.then((value) => ({ aborted: false as const, value }));
    if (signal.aborted) return Promise.resolve({ aborted: true as const });
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve({ aborted: true as const });
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve({ aborted: false as const, value });
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function decideOnEndpoint(
    reader: Rpc,
    signature: Sig,
    lastValidBlockHeight: number,
    signal?: AbortSignal,
    passBoundsToConfirm = true,
  ): Promise<EndpointDecision | "cancelled"> {
    if (signal?.aborted) return "cancelled";
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
      return { state: "undecided", message: "Invalid block height expiry bound." };
    }
    if (isConfirmable(reader)) {
      try {
        const confirmOpts = passBoundsToConfirm
          ? { lastValidBlockHeight, timeoutMs: confirmTimeoutMs, pollIntervalMs }
          : { lastValidBlockHeight };
        const raced = await raceAbort(reader.confirm(signature, confirmOpts), signal);
        if (raced.aborted) return "cancelled";
        const status = raced.value;
        if (status.err) return { state: "failed", status };
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
          return { state: "confirmed", status };
        }
        return { state: "undecided", message: "Transaction status is not yet confirmed." };
      } catch (e) {
        if (signal?.aborted) return "cancelled";
        if (isTransactionExpiredError(e)) {
          return verifyExpiredPlausibility(reader, signature, lastValidBlockHeight, e);
        }
        const text = errorMessage(e);
        if (/^Transaction failed:/i.test(text)) {
          return {
            state: "failed",
            status: { signature, slot: 0, confirmationStatus: "confirmed", err: text.replace(/^Transaction failed:\s*/i, "") },
          };
        }
        return { state: "undecided", message: text };
      }
    }

    const deadline = now() + confirmTimeoutMs;
    try {
      for (;;) {
        if (signal?.aborted) return "cancelled";
        const [status] = await reader.getSignatureStatuses([signature]);
        if (signal?.aborted) return "cancelled";
        if (status?.err) return { state: "failed", status };
        if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
          return { state: "confirmed", status };
        }
        if (now() >= deadline) return { state: "undecided", message: "Confirmation timed out" };
        await wait(Math.min(pollIntervalMs, Math.max(0, deadline - now())), signal);
      }
    } catch (e) {
      if (signal?.aborted) return "cancelled";
      return { state: "undecided", message: errorMessage(e) };
    }
  }

  function toBroadcastResult(
    signature: Sig,
    decision: EndpointDecision | "cancelled",
    stats: BroadcastStats,
  ): BroadcastResult {
    const snap: BroadcastStats = { ...stats, secondaryUnsupported };
    // A landed transaction changed accounts: no read after this reuses an answer from before it.
    if (decision !== "cancelled" && (decision.state === "confirmed" || decision.state === "failed")) forgetSharedReads();
    if (decision === "cancelled") return { state: "cancelled", signature, stats: snap };
    if (decision.state === "confirmed") return { state: "confirmed", signature, status: decision.status, stats: snap };
    if (decision.state === "failed") {
      return { state: "failed", signature, status: decision.status, err: decision.status.err ?? "Transaction failed", stats: snap };
    }
    if (decision.state === "expired") {
      return {
        state: "expired",
        signature,
        ...(decision.blockHeight !== undefined ? { blockHeight: decision.blockHeight } : {}),
        ...(decision.slot !== undefined ? { slot: decision.slot } : {}),
        stats: snap,
      };
    }
    return { state: "undecided", signature, message: decision.message, stats: snap };
  }

  async function decide(signature: Sig, lastValidBlockHeight: number, options: DecideOptions = {}): Promise<BroadcastResult> {
    const stats: BroadcastStats = {
      sends: options.initialSends ?? 0,
      resendRounds: 0,
      resendAccepted: 0,
      resendErrors: 0,
      secondaryUnsupported,
    };
    const signal = options.signal;
    if (signal?.aborted) {
      return { state: "cancelled", signature, stats: { ...stats } };
    }
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) {
      return { state: "undecided", signature, message: "Invalid block height expiry bound.", stats: { ...stats } };
    }

    const signedB64 = options.signed !== undefined ? normalizeSignedB64(options.signed) : undefined;
    const verifyLanded = options.verifyLanded ?? defaultVerifyLanded;
    const resendOpts: SendOptions = skipPreflightOnResend ? { skipPreflight: true, maxRetries: 0 } : { maxRetries: 0 };

    const runResendRound = async (): Promise<void> => {
      if (!signedB64 || !primarySender) return;
      stats.resendRounds += 1;
      const trySecondary = Boolean(secondarySender) && !secondaryUnsupported;
      const calls: Promise<Sig>[] = [primarySender(signedB64, resendOpts)];
      if (trySecondary) calls.push(secondarySender!(signedB64, resendOpts));
      stats.sends += calls.length;
      const results = await Promise.allSettled(calls);
      if (results[0]?.status === "fulfilled") {
        stats.resendAccepted += 1;
      } else if (results[0]?.status === "rejected") {
        stats.resendErrors += 1;
      }
      if (trySecondary && results[1]) {
        if (results[1].status === "fulfilled") {
          stats.resendAccepted += 1;
        } else {
          stats.resendErrors += 1;
          if (isSendMethodUnsupported(results[1].reason)) {
            secondaryUnsupported = true;
            stats.secondaryUnsupported = true;
          }
        }
      }
    };

    // Primary production path: two independent status readers + two-endpoint blockhash expiry.
    if (pairReaders && expiryChecker) {
      const deadline = now() + confirmTimeoutMs;
      let everConfirmedOrFailed = false;
      let seenConfirmed: SignatureStatus | null = null;
      let lastExpiryCheckAt = -Infinity;
      let lastSentAt = now();
      let resendInFlight: Promise<void> | null = null;

      const readOne = async (
        reader: Rpc,
      ): Promise<{ ok: true; status: SignatureStatus | null } | { ok: false; message: string }> => {
        try {
          const [status] = await reader.getSignatureStatuses([signature]);
          return { ok: true, status: status ?? null };
        } catch (e) {
          return { ok: false, message: errorMessage(e) };
        }
      };

      const readPair = () => Promise.all([readOne(pairReaders[0]), readOne(pairReaders[1])]);

      const evaluatePair = async (
        r0: { ok: true; status: SignatureStatus | null } | { ok: false; message: string },
        r1: { ok: true; status: SignatureStatus | null } | { ok: false; message: string },
      ): Promise<EndpointDecision | null> => {
        const c0 = r0.ok ? classifySingleStatus(r0.status) : null;
        const c1 = r1.ok ? classifySingleStatus(r1.status) : null;
        if (c0 === "confirmed" || c0 === "failed" || c1 === "confirmed" || c1 === "failed") {
          everConfirmedOrFailed = true;
        }
        if (c0 === "confirmed") seenConfirmed = r0.ok ? r0.status : seenConfirmed;
        else if (c1 === "confirmed") seenConfirmed = r1.ok ? r1.status : seenConfirmed;

        if (r0.ok && r1.ok) {
          if (c0 === "confirmed" && c1 === "confirmed") return { state: "confirmed", status: r0.status! };
          if (c0 === "failed" && c1 === "failed") return { state: "failed", status: r0.status! };
          if ((c0 === "confirmed" && c1 === "failed") || (c0 === "failed" && c1 === "confirmed")) {
            return {
              state: "undecided",
              message: "The two endpoints disagree on this transaction's status. Check again before taking action.",
            };
          }
        }
        if (seenConfirmed && verifyLanded) {
          try {
            if (await verifyLanded()) return { state: "confirmed", status: seenConfirmed };
          } catch {
            // Keep polling when auxiliary landing probe fails transiently.
          }
        }
        return null;
      };

      const checkExpiredAndRecheck = async (): Promise<EndpointDecision | null> => {
        let expiry: BlockhashExpiryDecision;
        try {
          expiry = await expiryChecker(lastValidBlockHeight);
        } catch {
          return null;
        }
        if (signal?.aborted) return null;
        if (expiry.state !== "expired") return null;
        // Recheck signature history on both endpoints AFTER confirming blockHeight > lastValidBlockHeight
        // so a transaction that landed at the boundary is never misclassified as expired.
        const [re0, re1] = await readPair();
        if (signal?.aborted) return null;
        const reDecided = await evaluatePair(re0, re1);
        if (reDecided) return reDecided;
        if (!everConfirmedOrFailed && re0.ok && re0.status === null && re1.ok && re1.status === null) {
          if (verifyLanded) {
            try {
              if (await verifyLanded()) {
                return { state: "confirmed", status: { signature, slot: 0, err: null, confirmationStatus: "confirmed" } };
              }
            } catch {
              // Fall through to expired when probe fails while both endpoints proved expiry + missing sig.
            }
          }
          return {
            state: "expired",
            blockHeight: expiry.blockHeight,
            slot: Math.min(expiry.slots[0], expiry.slots[1]),
          };
        }
        return null;
      };

      for (;;) {
        if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);

        const [r0, r1] = await readPair();
        if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);
        const decided = await evaluatePair(r0, r1);
        if (decided) return toBroadcastResult(signature, decided, stats);

        const currentNow = now();
        const bothMissing = r0.ok && r0.status === null && r1.ok && r1.status === null;
        const seenOnChain = (r0.ok && r0.status !== null) || (r1.ok && r1.status !== null);

        if (!everConfirmedOrFailed && bothMissing && currentNow - lastExpiryCheckAt >= expiryPollIntervalMs) {
          lastExpiryCheckAt = currentNow;
          const expiredDecision = await checkExpiredAndRecheck();
          if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);
          if (expiredDecision) return toBroadcastResult(signature, expiredDecision, stats);
        }

        // At the confirmation cap, perform one final status + expiry check before reporting undecided.
        if (now() >= deadline) {
          const [f0, f1] = await readPair();
          if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);
          const finalDecided = await evaluatePair(f0, f1);
          if (finalDecided) return toBroadcastResult(signature, finalDecided, stats);
          if (!everConfirmedOrFailed) {
            const finalExpired = await checkExpiredAndRecheck();
            if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);
            if (finalExpired) return toBroadcastResult(signature, finalExpired, stats);
          }
          if (seenConfirmed && verifyLanded) {
            try {
              if (await verifyLanded()) return toBroadcastResult(signature, { state: "confirmed", status: seenConfirmed }, stats);
            } catch {
              // Stay undecided.
            }
          }
          return toBroadcastResult(signature, { state: "undecided", message: BROADCAST_UNDECIDED_MESSAGE }, stats);
        }

        // Re-send identical signed bytes on bounded interval while unseen and unexpired.
        const shouldResend =
          signedB64 !== undefined &&
          !everConfirmedOrFailed &&
          !seenOnChain &&
          resendInFlight === null &&
          now() - lastSentAt >= resendIntervalMs;

        if (shouldResend) {
          lastSentAt = now();
          const p = runResendRound().finally(() => {
            if (resendInFlight === p) resendInFlight = null;
          });
          resendInFlight = p;
          if (sleep) await p;
        }

        if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);
        const remaining = Math.max(0, deadline - now());
        if (remaining === 0) continue;
        const nextResendIn =
          signedB64 !== undefined && !everConfirmedOrFailed && !seenOnChain
            ? Math.max(0, lastSentAt + resendIntervalMs - now())
            : remaining;
        const nextWait = Math.min(pollIntervalMs, nextResendIn, remaining);
        if (nextWait > 0) await wait(nextWait, signal);
      }
    }

    // Helper for fallback modes that run confirmation alongside a bounded rebroadcast loop.
    const stopRebroadcast = new AbortController();
    const onExternalAbort = () => stopRebroadcast.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    const rebroadcastLoop = signedB64 && primarySender
      ? (async () => {
          while (!stopRebroadcast.signal.aborted) {
            await wait(resendIntervalMs, stopRebroadcast.signal);
            if (stopRebroadcast.signal.aborted) break;
            await runResendRound();
          }
        })()
      : null;

    try {
      // Two-endpoint status readers without an explicit `checkBlockhashExpiry` helper.
      if (pairReaders) {
        const [first, second] = await Promise.all([
          decideOnEndpoint(pairReaders[0], signature, lastValidBlockHeight, signal, true),
          decideOnEndpoint(pairReaders[1], signature, lastValidBlockHeight, signal, true),
        ]);
        stopRebroadcast.abort();
        void rebroadcastLoop;
        if (first === "cancelled" || second === "cancelled" || signal?.aborted) {
          return toBroadcastResult(signature, "cancelled", stats);
        }
        return toBroadcastResult(signature, combineEndpointDecisions(first, second), stats);
      }

      // Single-client / custom-confirm fallback (local chains and unit tests).
      if (confirm) {
        try {
          const raced = await raceAbort(confirm(signature, lastValidBlockHeight), signal);
          stopRebroadcast.abort();
          void rebroadcastLoop;
          if (raced.aborted) return toBroadcastResult(signature, "cancelled", stats);
          const status = raced.value;
          if (status.err) return toBroadcastResult(signature, { state: "failed", status }, stats);
          if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
            return toBroadcastResult(signature, { state: "confirmed", status }, stats);
          }
          return toBroadcastResult(signature, { state: "undecided", message: "Transaction status is not yet confirmed." }, stats);
        } catch (e) {
          stopRebroadcast.abort();
          void rebroadcastLoop;
          if (signal?.aborted) return toBroadcastResult(signature, "cancelled", stats);
          if (isTransactionExpiredError(e) && primaryClient) {
            return toBroadcastResult(signature, await verifyExpiredPlausibility(primaryClient, signature, lastValidBlockHeight, e), stats);
          }
          const text = errorMessage(e);
          if (/^Transaction failed:/i.test(text)) {
            return toBroadcastResult(
              signature,
              { state: "failed", status: { signature, slot: 0, confirmationStatus: "confirmed", err: text.replace(/^Transaction failed:\s*/i, "") } },
              stats,
            );
          }
          return toBroadcastResult(signature, { state: "undecided", message: text }, stats);
        }
      }

      if (!primaryClient) {
        stopRebroadcast.abort();
        void rebroadcastLoop;
        return toBroadcastResult(signature, { state: "undecided", message: "No RPC client available to confirm transaction." }, stats);
      }

      // Single local client: omit extra confirm options unless explicitly configured.
      const passBounds = config.confirmTimeoutMs !== undefined || config.pollIntervalMs !== undefined;
      const decision = await decideOnEndpoint(primaryClient, signature, lastValidBlockHeight, signal, passBounds);
      stopRebroadcast.abort();
      void rebroadcastLoop;
      return toBroadcastResult(signature, decision, stats);
    } finally {
      stopRebroadcast.abort();
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  return { sendFirstRound, decide };
}

export interface BroadcastTransactionOptions extends BroadcasterConfig {
  /** Signed wire transaction bytes (`Uint8Array` or base64). Never modified or re-signed. */
  readonly signed: Uint8Array | string;
  /** Optional pre-verified fee-payer signature; extracted from `signed` when omitted. */
  readonly signature?: Sig;
  readonly lastValidBlockHeight: number;
  /** When true, skips initial broadcast and watches the existing signature without re-sending. */
  readonly resumeOnly?: boolean;
  /** Cancellation signal (e.g. sheet closed or component unmounted). */
  readonly signal?: AbortSignal;
}

/**
 * Broadcasts one signed transaction through the shared broadcaster and polls until confirmed,
 * failed on chain, expired on both endpoints, undecided at the 120 s cap, or cancelled.
 */
export async function broadcastTransaction(options: BroadcastTransactionOptions): Promise<BroadcastResult> {
  const { signed, signature: explicitSig, lastValidBlockHeight, resumeOnly = false, signal, ...config } = options;
  const knownSig = explicitSig && explicitSig !== "" ? explicitSig : extractSignature(signed);
  const emptyStats: BroadcastStats = {
    sends: 0,
    resendRounds: 0,
    resendAccepted: 0,
    resendErrors: 0,
    secondaryUnsupported: false,
  };

  if (signal?.aborted) {
    return knownSig ? { state: "cancelled", signature: knownSig, stats: emptyStats } : { state: "cancelled", stats: emptyStats };
  }

  const broadcaster = createBroadcaster(config);

  if (resumeOnly) {
    if (!knownSig) {
      return {
        state: "undecided",
        signature: "",
        message: BROADCAST_UNDECIDED_MESSAGE,
        stats: emptyStats,
      };
    }
    return broadcaster.decide(knownSig, lastValidBlockHeight, { signal });
  }

  const first = await broadcaster.sendFirstRound(signed);
  const firstStats: BroadcastStats = {
    sends: first.sends,
    resendRounds: 0,
    resendAccepted: 0,
    resendErrors: 0,
    secondaryUnsupported: first.secondaryUnsupported,
  };

  if (!first.accepted && first.definiteRefusal) {
    return {
      state: "notSent",
      message: first.message && first.message !== "" ? first.message : "Not sent",
      error: first.error,
      stats: firstStats,
    };
  }

  const signature = knownSig ?? first.signature;
  if (!signature) {
    return {
      state: "notSent",
      message: first.message && first.message !== "" ? first.message : "Not sent",
      error: first.error ?? new Error("Transaction has no signature"),
      stats: firstStats,
    };
  }

  if (signal?.aborted) {
    return { state: "cancelled", signature, stats: firstStats };
  }

  // On a single-client local chain with no pair and no expiry checker, do not run background
  // re-sends during the simulated confirm delay.
  const hasTwoEndpointLoop = Boolean((config.statusReaders ?? config.endpoints) || config.checkBlockhashExpiry || (config.rpc && hasExpiryCheck(config.rpc)));
  return broadcaster.decide(signature, lastValidBlockHeight, {
    ...(hasTwoEndpointLoop ? { signed } : {}),
    initialSends: first.sends,
    signal,
  });
}
