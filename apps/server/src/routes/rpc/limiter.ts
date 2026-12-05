import { PACKET_DATA_SIZE, parseTransaction } from "@opensquadron/txcheck";
import { decodeBase58, encodeBase58 } from "../../core/base58.ts";

/** Window during which re-sends of a previously forwarded signed transaction bypass the send limit. */
export const RESEND_WINDOW_MS = 150_000;

/** Maximum re-sends forwarded per signed transaction within `RESEND_WINDOW_MS` (after the initial send). */
export const DEFAULT_TX_RESEND_MAX = 60;

const MAX_TRACKED_TXS = 10_000;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Extracts the canonical base58 first signature of a signed Solana wire transaction carried in a
 * `sendTransaction` JSON-RPC request. Returns null for non-`sendTransaction` items, malformed
 * wire bodies, or unsigned (all-zero first signature) transactions so they remain subject to the
 * ordinary send rate limit.
 */
export function extractSignedTransactionSignature(item: unknown): string | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
  const row = item as { method?: unknown; params?: unknown };
  if (row.method !== "sendTransaction" || !Array.isArray(row.params)) return null;
  const encoded = row.params[0];
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > 2_048) return null;

  const opts = row.params[1];
  const encoding =
    opts !== undefined && typeof opts === "object" && opts !== null && !Array.isArray(opts)
      ? (opts as { encoding?: unknown }).encoding
      : undefined;

  let wire: Uint8Array;
  if (encoding === "base64") {
    if (!BASE64_RE.test(encoded)) return null;
    wire = Buffer.from(encoded, "base64");
  } else if (encoding === undefined || encoding === "base58") {
    try {
      wire = decodeBase58(encoded);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (wire.length === 0 || wire.length > PACKET_DATA_SIZE) return null;
  let parsed;
  try {
    parsed = parseTransaction(wire);
  } catch {
    return null;
  }
  const firstSig = parsed.signatures[0];
  if (!firstSig || firstSig.length !== 64 || !firstSig.some((b) => b !== 0)) return null;
  return encodeBase58(firstSig);
}

interface ResendEntry {
  expiresAt: number;
  resends: number;
}

export type ResendCheckResult =
  | { known: false }
  | { known: true; allowed: true }
  | { known: true; allowed: false; resetAt: number };

export interface SendResendTrackerOptions {
  windowMs?: number;
  maxResends?: number;
  maxEntries?: number;
}

/**
 * Tracks recently forwarded signed transactions per client peer so identical-signature re-sends
 * within `windowMs` (150 s) do not consume the 20/60 s distinct-send budget while remaining
 * strictly capped at `maxResends` forwards per transaction.
 */
export class SendResendTracker {
  private readonly entries = new Map<string, ResendEntry>();
  private readonly windowMs: number;
  private readonly maxResends: number;
  private readonly maxEntries: number;

  constructor(options: SendResendTrackerOptions = {}) {
    this.windowMs = options.windowMs ?? RESEND_WINDOW_MS;
    this.maxResends = options.maxResends ?? DEFAULT_TX_RESEND_MAX;
    this.maxEntries = options.maxEntries ?? MAX_TRACKED_TXS;
  }

  private key(peer: string, signature: string): string {
    return `${peer}:${signature}`;
  }

  private prune(time: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= time) this.entries.delete(k);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Checks whether `(peer, signature)` is an active re-send and consumes one re-send slot if allowed. */
  checkResend(peer: string, signature: string, time: number): ResendCheckResult {
    const k = this.key(peer, signature);
    const entry = this.entries.get(k);
    if (!entry) return { known: false };
    if (entry.expiresAt <= time) {
      this.entries.delete(k);
      return { known: false };
    }
    if (entry.resends >= this.maxResends) {
      return { known: true, allowed: false, resetAt: entry.expiresAt };
    }
    entry.resends += 1;
    return { known: true, allowed: true };
  }

  /** Records the initial forward of `(peer, signature)` for `windowMs` with 0 re-sends used so far. */
  recordFirstSend(peer: string, signature: string, time: number): void {
    if (this.entries.size >= this.maxEntries) this.prune(time);
    this.entries.set(this.key(peer, signature), {
      expiresAt: time + this.windowMs,
      resends: 0,
    });
  }

  /** Reverts a mutation from an aborted batch that failed rate-limiting before forwarding. */
  rollback(mutations: readonly ({ kind: "added"; key: string } | { kind: "incremented"; key: string })[]): void {
    for (let i = mutations.length - 1; i >= 0; i--) {
      const m = mutations[i]!;
      if (m.kind === "added") {
        this.entries.delete(m.key);
      } else {
        const entry = this.entries.get(m.key);
        if (entry && entry.resends > 0) entry.resends -= 1;
      }
    }
  }

  keyFor(peer: string, signature: string): string {
    return this.key(peer, signature);
  }
}
