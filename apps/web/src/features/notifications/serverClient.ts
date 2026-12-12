/**
 * Optional Telegram handshake. The published API has no Telegram link routes.
 * A server must report the connected wallet in its status before we can trust
 * a channel or offer an action on an existing session.
 */
import type { LinkStart, LinkStatus, NotifyClient } from "./client.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Context = { wallet: string; signal: AbortSignal };

function botLink(text: string): boolean {
  try {
    const url = new URL(text);
    return url.origin === "https://t.me" && !url.username && !url.password && /^\/[A-Za-z0-9_]{1,32}$/.test(url.pathname)
      && !url.hash && (!url.search || /^\?start=[A-Za-z0-9_-]{1,64}$/.test(url.search));
  } catch {
    return false;
  }
}

export function serverClient(serverUrl: string, fetcher: Fetch = fetch, context?: Context): NotifyClient {
  const call = async (method: string, path: string): Promise<unknown> => {
    if (!serverUrl) throw new Error("No server is set");
    const timeout = AbortSignal.timeout(8000);
    const signal = context ? AbortSignal.any([context.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const response = await fetcher(`${serverUrl}/v1/notify/telegram${path}`, {
      method, credentials: "include", headers: { accept: "application/json" }, signal, redirect: "error", cache: "no-store",
    });
    signal.throwIfAborted();
    if (!response.ok) throw Object.assign(new Error(`Server answered ${response.status}`), { status: response.status });
    return response.status === 204 ? null : response.json();
  };
  const status = (value: unknown): LinkStatus => {
    const v = value as { wallet?: unknown; linked?: unknown; handle?: unknown } | null;
    if (context && v?.wallet !== context.wallet) return { linked: false, off: true };
    if (v?.linked === false) return { linked: false };
    if (v?.linked !== true || typeof v.handle !== "string" || !/^@[A-Za-z0-9_]{1,32}$/.test(v.handle)) {
      throw new Error("Unexpected link response");
    }
    return { linked: true, handle: v.handle };
  };
  return {
    status: async () => {
      try {
        return status(await call("GET", ""));
      } catch (e) {
        const code = (e as { status?: number }).status;
        if (code === 404 || code === 405 || code === 501) return { linked: false, off: true };
        throw e;
      }
    },
    startLink: async (): Promise<LinkStart> => {
      const v = await call("POST", "/link") as { code?: unknown; botUrl?: unknown } | null;
      if (typeof v?.code !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(v.code) || typeof v.botUrl !== "string" || !botLink(v.botUrl)) {
        throw new Error("Unexpected link instructions");
      }
      return { code: v.code, botUrl: v.botUrl };
    },
    checkLink: async (code) => status(await call("GET", `/link/${encodeURIComponent(code)}`)),
    sendTest: async () => {
      const v = await call("POST", "/test") as { delivered?: unknown } | null;
      return { delivered: v?.delivered === true };
    },
    unlink: async () => void (await call("DELETE", "")),
  };
}
