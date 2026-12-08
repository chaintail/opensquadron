/**
 * Pure helpers for the read-only `list-check` mode: the S03 book a device holds after it created a
 * squadron, and a compact record of what each RPC read on the squadrons screen returned.
 *
 * `list-check` holds no key, asks the wallet for no signature and sends no transaction.
 */
import type { Address } from "@opensquadron/contracts";

/** Local storage key of the S03 book (apps/web/src/features/squadrons/book.ts `BOOK_KEY`). */
export const LIST_CHECK_BOOK_KEY = "opensquadron.squadrons.v1";

/**
 * The book exactly as S04 leaves it after a create lands (`markPendingSquadron` then
 * `openSquadron`): the squadron added, opened, and pending until both endpoints serve it.
 */
export function createdSquadronBook(multisig: Address, signature: string | null, now: number): string {
  return JSON.stringify({
    version: 1,
    seeded: true,
    added: [multisig],
    archived: [],
    names: {},
    current: multisig,
    ...(signature ? { pending: { [multisig]: { signature, createdAt: now } } } : {}),
  });
}

export interface RpcReadRecord {
  readonly host: string;
  readonly method: string;
  readonly status: number;
  /** JSON-RPC error message, or a note when the body did not parse. */
  readonly error?: string;
  readonly slot?: number;
  /** For account reads naming a watched address: whether each watched account was present. */
  readonly watched?: Record<string, "present" | "absent">;
  readonly count?: number;
}

type Json = Record<string, unknown>;

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

function watchedAccounts(method: string, params: unknown, result: unknown, watch: readonly Address[]): Record<string, "present" | "absent"> | undefined {
  const p = Array.isArray(params) ? params : [];
  const value = (result as Json | undefined)?.value;
  const out: Record<string, "present" | "absent"> = {};
  if (method === "getAccountInfo" && typeof p[0] === "string" && watch.includes(p[0])) {
    out[p[0]] = value ? "present" : "absent";
  }
  if (method === "getMultipleAccounts" && Array.isArray(p[0]) && Array.isArray(value)) {
    (p[0] as unknown[]).forEach((key, i) => {
      if (typeof key === "string" && watch.includes(key)) out[key] = value[i] ? "present" : "absent";
    });
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Pairs a JSON-RPC request body with its response body. Never includes request headers. */
export function summarizeRpcExchange(
  url: string,
  status: number,
  requestBody: string | null,
  responseBody: string,
  watch: readonly Address[],
): RpcReadRecord[] {
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    host = "unknown";
  }
  let requests: Json[];
  try {
    requests = asList(JSON.parse(requestBody ?? "null")).filter((r): r is Json => typeof r === "object" && r !== null);
  } catch {
    return [{ host, method: "unknown", status, error: "request body is not JSON" }];
  }
  let responses: Json[];
  try {
    responses = asList(JSON.parse(responseBody)).filter((r): r is Json => typeof r === "object" && r !== null);
  } catch {
    return requests.map((r) => ({ host, method: String(r.method ?? "unknown"), status, error: `response is not JSON (${responseBody.slice(0, 80)})` }));
  }
  const byId = new Map(responses.map((r) => [String(r.id), r]));
  return requests.map((req, i) => {
    const method = String(req.method ?? "unknown");
    const res = byId.get(String(req.id)) ?? responses[i];
    if (!res) return { host, method, status, error: "no response for request" };
    const err = res.error as Json | undefined;
    if (err) return { host, method, status, error: `${String(err.code ?? "")} ${String(err.message ?? "")}`.trim() };
    const result = res.result as Json | undefined;
    const ctx = result && typeof result === "object" ? (result.context as Json | undefined) : undefined;
    const slot = typeof ctx?.slot === "number" ? ctx.slot : undefined;
    const value = result && typeof result === "object" && "value" in result ? result.value : result;
    const watched = watchedAccounts(method, req.params, result, watch);
    return {
      host,
      method,
      status,
      ...(slot !== undefined ? { slot } : {}),
      ...(Array.isArray(value) ? { count: value.length } : {}),
      ...(watched ? { watched } : {}),
    };
  });
}
