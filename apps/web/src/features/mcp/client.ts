/**
 * What S27 needs from the server: the AI apps paired with the signed-in member, removing one, and
 * making an access code for a local server. The contracts carry the list's type (`PairedClient`,
 * v1.3) and the OAuth sign-in (MCP-02), but no data hook and no route for the list, the removal or
 * the code, so this interface stands in for them; the routes behind `serverClient` and a
 * `usePairedClients` hook are change requests (see the pull request).
 *
 * Development builds use the local client in `fixtureClient.ts`, imported only behind
 * `import.meta.env.DEV`; release builds use the server client.
 */
import type { PairedClient } from "@opensquadron/contracts";

export interface NewCode {
  /** The code as a client row: `mode: "local"`, with the time it was made. */
  client: PairedClient;
  /** The single-use secret. It is shown once and kept nowhere. */
  code: string;
}

export interface McpClient {
  list(): Promise<PairedClient[]>;
  /** Removes a paired app, or revokes an access code (both are a client id). */
  remove(clientId: string): Promise<void>;
  createCode(): Promise<NewCode>;
}

let injected: McpClient | null = null;
let resolved: { serverUrl: string; client: Promise<McpClient> } | null = null;

/** Replaces the client for one page: the development harness and tests use this seam. */
export function setMcpClient(client: McpClient | null): void {
  injected = client;
  resolved = null;
}

async function resolve(serverUrl: string): Promise<McpClient> {
  if (injected) return injected;
  if (resolved?.serverUrl !== serverUrl) {
    resolved = {
      serverUrl,
      client: (async () => {
        if (import.meta.env.DEV) return (await import("./fixtureClient.ts")).pageFixtureClient();
        const { serverClient } = await import("./serverClient.ts");
        return serverClient(serverUrl);
      })(),
    };
  }
  return resolved.client;
}

/** The client every screen calls, bound to the server named in Settings; it resolves the real one on first use. */
export function mcpClient(serverUrl: string): McpClient {
  return {
    list: async () => (await resolve(serverUrl)).list(),
    remove: async (id) => (await resolve(serverUrl)).remove(id),
    createCode: async () => (await resolve(serverUrl)).createCode(),
  };
}
