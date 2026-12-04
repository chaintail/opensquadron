/**
 * One JSON POST with a timeout. Errors carry the status and a short body excerpt, never a header.
 */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface HttpOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

export async function postJson(url: string, headers: Record<string, string>, body: unknown, opts: HttpOptions): Promise<unknown> {
  const doFetch: FetchLike = opts.fetch ?? ((u, init) => fetch(u, init));
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`model request failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("model request failed: reply is not JSON");
  }
}
