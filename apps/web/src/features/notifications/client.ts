/**
 * What S26 needs from the server: link a Telegram chat, say whether it is linked, send a test,
 * and unlink. The contracts carry the device registration (`DeviceRegistration`, `/v1/devices`)
 * but not the link handshake, so the handshake is this interface; the server routes behind
 * `serverClient` are a change request to the server owner (see the pull request).
 *
 * Development builds use the local client; release builds use the server client. The local
 * client lives in `fixtureClient.ts` and is imported only behind `import.meta.env.DEV`.
 */

export interface LinkStart {
  /** One-time code the person sends to the bot. */
  code: string;
  /** Opens the bot in Telegram. */
  botUrl: string;
}

/** `off`: the server has no Telegram alerts (it does not offer the route). */
export type LinkStatus = { linked: true; handle: string } | { linked: false; off?: true };

export interface NotifyClient {
  status(): Promise<LinkStatus>;
  startLink(): Promise<LinkStart>;
  checkLink(code: string): Promise<LinkStatus>;
  sendTest(): Promise<{ delivered: boolean }>;
  unlink(): Promise<void>;
}

let injected: NotifyClient | null = null;
let resolved: Promise<NotifyClient> | null = null;

/** Replaces the client for one page: the development harness and tests use this seam. */
export function setNotifyClient(client: NotifyClient | null): void {
  injected = client;
  resolved = null;
}

async function resolve(): Promise<NotifyClient> {
  if (injected) return injected;
  resolved ??= (async () => {
    if (import.meta.env.DEV) return (await import("./fixtureClient.ts")).createFixtureClient();
    const { serverClient } = await import("./serverClient.ts");
    const { loadSettings } = await import("../../app/SettingsProvider.tsx");
    return serverClient(loadSettings().serverUrl);
  })();
  return resolved;
}

/** The client every screen calls; it resolves the real one on first use. */
export const notifyClient: NotifyClient = {
  status: async () => (await resolve()).status(),
  startLink: async () => (await resolve()).startLink(),
  checkLink: async (code) => (await resolve()).checkLink(code),
  sendTest: async () => (await resolve()).sendTest(),
  unlink: async () => (await resolve()).unlink(),
};
