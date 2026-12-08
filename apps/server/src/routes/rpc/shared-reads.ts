import type { JsonRpcRequest, JsonRpcResponse } from "@opensquadron/contracts";

/**
 * Pure reads whose answer is the same for every caller within a second or two, so identical
 * concurrent requests share one upstream call and a success is reused briefly. Reads a signing
 * flow needs fresh (blockhash, slot, height, epoch, fees, signature statuses) and sends are never
 * shared.
 */
export const SHARED_METHODS: readonly string[] = Object.freeze([
  "getAccountInfo",
  "getBalance",
  "getBlockTime",
  "getGenesisHash",
  "getMinimumBalanceForRentExemption",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getSignaturesForAddress",
  "getTokenAccountBalance",
  "getTokenAccountsByDelegate",
  "getTokenAccountsByOwner",
  "getTokenLargestAccounts",
  "getTokenSupply",
  "getTransaction",
  "getVersion",
]);

const shared = new Set(SHARED_METHODS);
const MAX_ENTRIES = 2_000;
const MAX_ANSWER_CHARS = 256 * 1024;

/** JSON with object keys sorted, so `{a,b}` and `{b,a}` give the same key. */
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map((k) => `${JSON.stringify(k)}:${stable(row[k])}`).join(",")}}`;
  }
  return String(JSON.stringify(value));
};

/** Key for a request identical callers may share, or undefined when the method is never shared. */
export const sharedKey = (request: JsonRpcRequest): string | undefined =>
  shared.has(request.method) ? `${request.method} ${stable(request.params)}` : undefined;

/** Successful shared reads kept for `ttlMs` (0 keeps nothing), oldest evicted first. */
export class ReadCache {
  private readonly entries = new Map<string, { at: number; answer: JsonRpcResponse }>();
  private readonly ttlMs: number;
  constructor(ttlMs: number) { this.ttlMs = ttlMs; }

  get(key: string, now: number): JsonRpcResponse | undefined {
    const entry = this.entries.get(key);
    if (entry && now - entry.at < this.ttlMs) return entry.answer;
    if (entry) this.entries.delete(key);
    return undefined;
  }

  set(key: string, answer: JsonRpcResponse, now: number): void {
    if (this.ttlMs <= 0 || "error" in answer || JSON.stringify(answer).length > MAX_ANSWER_CHARS) return;
    // Entries are in the order they were stored, so expired ones sit at the front.
    for (const [old, entry] of this.entries) { if (now - entry.at < this.ttlMs) break; this.entries.delete(old); }
    this.entries.delete(key);
    this.entries.set(key, { at: now, answer });
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }
}
