/**
 * The call log: one entry per provider call with the endpoint it named, the HTTP status (0 when the
 * call never produced one) and its latency. Adapters that report their own calls (`onCall`) feed
 * `record`; adapters that only take a `fetch` get a logging one from `fetch`.
 */
import type { CallLogEntry } from "@opensquadron/contracts";

export interface CallLogOptions {
  now?: () => number;
  /** Entries kept; the oldest are dropped first. */
  capacity?: number;
}

/** One endpoint (the URL without its query) and what the log knows of it. */
export interface EndpointSummary {
  provider: CallLogEntry["provider"];
  /** Origin and path, never the query. */
  endpoint: string;
  calls: number;
  failures: number;
  last: CallLogEntry;
  /** The last call that returned a live 2xx response. */
  lastLiveAt?: number;
}

export interface CallLog {
  /** Feed an adapter's `onCall` with this. */
  record(entry: CallLogEntry): void;
  /** Wrap a fetch so every request through it is logged; pass the result as the adapter's `fetch`. */
  fetch(provider: CallLogEntry["provider"], inner?: typeof globalThis.fetch): typeof globalThis.fetch;
  /** Oldest first. */
  entries(): CallLogEntry[];
  /** One row per provider and endpoint path, ordered by provider then path. */
  endpoints(): EndpointSummary[];
}

const SECRET_PARAM = /(?:api[-_]?key|apikey|secret|auth|signature|credential)/i;

/** The endpoint as it is logged: credentials in the query are removed. */
export function loggedEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of [...parsed.searchParams.keys()]) if (SECRET_PARAM.test(key)) parsed.searchParams.delete(key);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url.replace(/[?#].*$/, "");
  }
}

function endpointPath(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return parsed.origin + parsed.pathname;
  } catch {
    return endpoint.replace(/[?#].*$/, "");
  }
}

export function createCallLog(options: CallLogOptions = {}): CallLog {
  const now = options.now ?? Date.now;
  const capacity = options.capacity ?? 500;
  if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new Error("Invalid call log capacity");
  const rows: CallLogEntry[] = [];
  const lastLive = new Map<string, number>();
  const key = (e: CallLogEntry) => `${e.provider} ${endpointPath(e.endpoint)}`;
  const live = (status: number) => status >= 200 && status < 300;

  function record(entry: CallLogEntry): void {
    const copy: CallLogEntry = { ...entry, endpoint: loggedEndpoint(entry.endpoint) };
    if (live(copy.status) && copy.lastLiveAt === undefined) copy.lastLiveAt = copy.at + copy.latencyMs;
    // A failed call that an adapter answered from its retained response still reports when the last live one was.
    if (copy.lastLiveAt !== undefined) lastLive.set(key(copy), Math.max(lastLive.get(key(copy)) ?? 0, copy.lastLiveAt));
    rows.push(copy);
    if (rows.length > capacity) rows.splice(0, rows.length - capacity);
  }

  return {
    record,
    fetch(provider, inner) {
      return async (input, init) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const at = now();
        let status = 0;
        try {
          const response = await (inner ?? globalThis.fetch)(input, init);
          status = response.status;
          return response;
        } finally {
          record({ provider, endpoint: target, at, status, latencyMs: Math.max(0, now() - at) });
        }
      };
    },
    entries: () => rows.map((r) => ({ ...r })),
    endpoints() {
      const by = new Map<string, EndpointSummary>();
      for (const entry of rows) {
        const k = key(entry);
        const row = by.get(k) ?? { provider: entry.provider, endpoint: endpointPath(entry.endpoint), calls: 0, failures: 0, last: entry };
        row.calls += 1;
        if (!live(entry.status)) row.failures += 1;
        row.last = { ...entry };
        const at = lastLive.get(k);
        if (at !== undefined) row.lastLiveAt = at;
        by.set(k, row);
      }
      return [...by.values()].sort((a, b) => (a.provider + a.endpoint < b.provider + b.endpoint ? -1 : 1));
    },
  };
}
