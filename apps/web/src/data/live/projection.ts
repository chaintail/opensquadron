/**
 * A display-only request may opt into short-lived sharing on our own same-origin
 * proxy. Never alter third-party RPC requests, or rely on a custom header across
 * origins. Signing and confirmation clients do not import this adapter.
 */
export function projectionRequest(
  input: RequestInfo | URL, init: RequestInit | undefined, server: string | undefined,
  signal: AbortSignal, origin = globalThis.location?.origin,
): RequestInit {
  const out = { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal };
  if (!origin || !server || server.replace(/\/$/, "") !== origin) return out;
  const address = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (address !== origin + "/v1/rpc") return out;
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("X-OpenSquadron-Projection", "1");
  return { ...out, headers };
}
