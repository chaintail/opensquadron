/**
 * One JSON POST with a timeout. Errors carry the status and a short body excerpt, never a header.
 */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal; redirect?: "error" }) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

export interface HttpOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_MODEL_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readBounded(res: Awaited<ReturnType<FetchLike>>, maxBytes: number): Promise<string> {
  const declared = Number(res.headers?.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("model request failed: reply is too large");
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("model request failed: reply is too large");
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("model request failed: reply is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function postJson(url: string, headers: Record<string, string>, body: unknown, opts: HttpOptions): Promise<unknown> {
  const doFetch: FetchLike = opts.fetch ?? ((u, init) => fetch(u, init));
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const text = await readBounded(res, MAX_MODEL_RESPONSE_BYTES);
  if (!res.ok) throw new Error(`model request failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("model request failed: reply is not JSON");
  }
}
