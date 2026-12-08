/**
 * The release client: talks to the OpenSquadron server named in Settings.
 *
 * Routes (a change request to the server owner; none of them exists in `openapi.yaml` yet):
 *   GET    /v1/notify/telegram           -> { linked: boolean, handle?: string }
 *   POST   /v1/notify/telegram/link      -> { code: string, botUrl: string }
 *   GET    /v1/notify/telegram/link/:code -> { linked: boolean, handle?: string }
 *   POST   /v1/notify/telegram/test      -> { delivered: boolean }
 *   DELETE /v1/notify/telegram
 * The server answers only to the member session of `POST /v1/session`; this client sends no key.
 */
import type { LinkStart, LinkStatus, NotifyClient } from "./client.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function serverClient(serverUrl: string, fetcher: Fetch = (url, init) => fetch(url, init)): NotifyClient {
  const call = async (method: string, path: string): Promise<unknown> => {
    if (serverUrl === "") throw new Error("No server is set");
    const response = await fetcher(`${serverUrl}${path}`, { method, credentials: "include", headers: { accept: "application/json" } });
    if (!response.ok) throw Object.assign(new Error(`Server answered ${response.status}`), { status: response.status });
    return response.status === 204 ? null : response.json();
  };
  const status = (value: unknown): LinkStatus => {
    const v = value as { linked?: unknown; handle?: unknown } | null;
    return v?.linked === true && typeof v.handle === "string" ? { linked: true, handle: v.handle } : { linked: false };
  };
  return {
    status: async () => {
      try {
        return status(await call("GET", "/v1/notify/telegram"));
      } catch (e) {
        // A server without Telegram alerts does not have the route: that is not a failed read.
        if ((e as { status?: unknown }).status === 404) return { linked: false, off: true };
        throw e;
      }
    },
    startLink: async (): Promise<LinkStart> => {
      const v = (await call("POST", "/v1/notify/telegram/link")) as { code?: unknown; botUrl?: unknown } | null;
      if (typeof v?.code !== "string" || typeof v.botUrl !== "string" || !v.botUrl.startsWith("https://")) throw new Error("The server sent no link code");
      return { code: v.code, botUrl: v.botUrl };
    },
    checkLink: async (code) => status(await call("GET", `/v1/notify/telegram/link/${encodeURIComponent(code)}`)),
    sendTest: async () => {
      const v = (await call("POST", "/v1/notify/telegram/test")) as { delivered?: unknown } | null;
      return { delivered: v?.delivered === true };
    },
    unlink: async () => void (await call("DELETE", "/v1/notify/telegram")),
  };
}
