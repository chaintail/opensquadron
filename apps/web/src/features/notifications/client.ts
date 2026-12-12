/** Web Telegram linking uses a separate handshake from device registration.
 * Only a server with that optional capability can confirm a live link.
 * The development client simulates the interaction on this device.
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
  readonly preview?: boolean;
  status(): Promise<LinkStatus>;
  startLink(): Promise<LinkStart>;
  checkLink(code: string): Promise<LinkStatus>;
  sendTest(): Promise<{ delivered: boolean }>;
  unlink(): Promise<void>;
}

type Factory = (scope: string) => NotifyClient;
let injected: Factory | null = null;

/** Tests inject a fresh transport for each identity, server and network. */
export function setNotifyClient(factory: Factory | null): void {
  injected = factory;
}

export async function getNotifyClient(scope: string, server: string, wallet: string, signal: AbortSignal): Promise<NotifyClient | null> {
  if (import.meta.env.DEV) {
    if (injected) return injected(scope);
    const { createFixtureClient } = await import("./fixtureClient.ts");
    return createFixtureClient({ scope });
  }
  if (!server) return null;
  const { serverClient } = await import("./serverClient.ts");
  return serverClient(server, undefined, { wallet, signal });
}
