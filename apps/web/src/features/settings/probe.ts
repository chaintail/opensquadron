/**
 * The endpoint test of S02: ask each endpoint for the same stable account, time the answer, and
 * compare what came back. It tells a person whether the pair they set is answering and agreeing;
 * it is not the signing-path read, which re-reads and compares the accounts it signs against.
 * Pure over an injected fetch; tested under `node --test`.
 */

/** The rent sysvar: the same bytes on every endpoint at every slot. */
export const PROBE_ACCOUNT = "SysvarRent111111111111111111111111111111111";

/** Slots two answering endpoints may differ by and still count as the same moment. */
export const SLOT_GAP = 150;

export type Probe = { ok: true; ms: number; slot: number; data: string } | { ok: false };

export type Fetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export async function probeEndpoint(url: string, fetcher: Fetch, clock: () => number = () => performance.now(), timeoutMs = 8000): Promise<Probe> {
  const started = clock();
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[PROBE_ACCOUNT], { commitment: "confirmed", encoding: "base64" }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Math.max(0, Math.round(clock() - started));
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as { result?: { context?: { slot?: unknown }; value?: unknown[] } };
    const slot = body.result?.context?.slot;
    const account = body.result?.value?.[0] as { data?: unknown; lamports?: unknown } | null | undefined;
    if (typeof slot !== "number" || !Number.isSafeInteger(slot) || !account || !Array.isArray(account.data)) return { ok: false };
    return { ok: true, ms, slot, data: JSON.stringify([account.data, account.lamports]) };
  } catch {
    return { ok: false };
  }
}

export type Verdict =
  | { kind: "agree"; slot: number }
  | { kind: "down"; which: 1 | 2 }
  | { kind: "disagree" };

/** `a` is endpoint 1 and `b` is endpoint 2; a missing endpoint is a failed probe. */
export function compareProbes(a: Probe, b: Probe): Verdict {
  if (!a.ok) return { kind: "down", which: 1 };
  if (!b.ok) return { kind: "down", which: 2 };
  if (a.data !== b.data || Math.abs(a.slot - b.slot) > SLOT_GAP) return { kind: "disagree" };
  return { kind: "agree", slot: Math.max(a.slot, b.slot) };
}

const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);

/** The registrable name of a host: `mainnet.helius-rpc.com` and `rpc.helius-rpc.com` share `helius-rpc.com`. */
export function providerOf(url: string): string {
  const host = new URL(url).hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(":") || host === "localhost") return host;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const tld = parts[parts.length - 1] as string;
  const second = parts[parts.length - 2] as string;
  const keep = tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return parts.slice(-keep).join(".");
}

export function sameProvider(a: string, b: string): boolean {
  return providerOf(a) === providerOf(b);
}

/** A host short enough for one line, cut in the middle: `solana-mainnet.…rpc.example.com`. */
export function shortHost(url: string, max = 30): string {
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    return url;
  }
  if (host.length <= max) return host;
  const head = Math.ceil((max - 1) * 0.55);
  return `${host.slice(0, head)}…${host.slice(host.length - (max - 1 - head))}`;
}

/** 318204551 -> "318,204,551". */
export function slotText(slot: number): string {
  return String(slot).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
