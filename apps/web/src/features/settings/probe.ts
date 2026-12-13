/** Test a stable account at both providers. Signing performs its own verified reads. */
export const PROBE_ACCOUNT = "SysvarRent111111111111111111111111111111111";
export const SLOT_GAP = 150;

export type Probe = { ok: true; ms: number; slot: number; data: string } | { ok: false; limited?: boolean; denied?: boolean };
export type Fetch = (url: string, init: RequestInit) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

function validBytes(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

export async function probeEndpoint(
  url: string,
  fetcher: Fetch,
  { clock = () => performance.now(), timeoutMs = 8000, signal: cancel }: {
    clock?: () => number; timeoutMs?: number; signal?: AbortSignal;
  } = {},
): Promise<Probe> {
  const started = clock();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  try {
    signal.throwIfAborted();
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[PROBE_ACCOUNT], { commitment: "confirmed", encoding: "base64" }] }),
      redirect: "error",
      credentials: "omit",
      signal,
    });
    signal.throwIfAborted();
    if (response.status === 401 || response.status === 403) return { ok: false, denied: true };
    if (response.status === 429) return { ok: false, limited: true };
    if (!response.ok) return { ok: false };
    const body = await response.json() as {
      jsonrpc?: unknown; id?: unknown; error?: unknown;
      result?: { context?: { slot?: unknown }; value?: Array<{ data?: unknown } | null> };
    };
    signal.throwIfAborted();
    const slot = body.result?.context?.slot;
    const accounts = body.result?.value;
    const data = accounts?.[0]?.data;
    if (body.jsonrpc !== "2.0" || body.id !== 1 || body.error !== undefined
      || typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0
      || !Array.isArray(accounts) || accounts.length !== 1
      || !Array.isArray(data) || data.length !== 2 || data[1] !== "base64" || !validBytes(data[0])) {
      return { ok: false };
    }
    return { ok: true, ms: Math.max(0, Math.round(clock() - started)), slot, data: data[0] };
  } catch {
    return { ok: false };
  }
}

export type Verdict =
  | { kind: "agree"; slot: number }
  | { kind: "down"; which: 1 | 2 | "both" }
  | { kind: "disagree" };

export function compareProbes(a: Probe, b: Probe): Verdict {
  if (!a.ok) return { kind: "down", which: b.ok ? 1 : "both" };
  if (!b.ok) return { kind: "down", which: 2 };
  if (a.data !== b.data || Math.abs(a.slot - b.slot) > SLOT_GAP) return { kind: "disagree" };
  return { kind: "agree", slot: Math.max(a.slot, b.slot) };
}

/** A host short enough for one line, cut in the middle: `solana-mainnet.…rpc.example.com`. */
export function shortHost(url: string, max = 30): string {
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    return "Unknown provider";
  }
  if (host.length <= max) return host;
  const head = Math.ceil((max - 1) * 0.55);
  return `${host.slice(0, head)}…${host.slice(host.length - (max - 1 - head))}`;
}

/** 318204551 -> "318,204,551". */
export function slotText(slot: number): string {
  return String(slot).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
