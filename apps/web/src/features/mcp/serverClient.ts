/**
 * The release client: talks to the OpenSquadron server named in Settings.
 *
 * Routes (a change request to the server owner; none of them exists in `openapi.yaml` yet, and the
 * MCP sign-in of MCP-02 is not mounted in the server core):
 *   GET    /v1/mcp/clients        -> PairedClientList, newest pairing first
 *   DELETE /v1/mcp/clients/:id    -> 204; ends the grant and refuses its tokens from then on
 *   POST   /v1/mcp/codes          -> { client: PairedClient, code: string }, local servers only
 * The server answers only to the member session of `POST /v1/session`; this client sends no key.
 */
import { PairedClientListSchema, PairedClientSchema } from "@opensquadron/contracts";
import type { McpClient, NewCode } from "./client.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function serverClient(serverUrl: string, fetcher: Fetch = (url, init) => fetch(url, init)): McpClient {
  const call = async (method: string, path: string): Promise<unknown> => {
    if (serverUrl === "") throw new Error("No server is set");
    const response = await fetcher(`${serverUrl}${path}`, { method, credentials: "include", headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`Server answered ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  return {
    list: async () => PairedClientListSchema.parse(await call("GET", "/v1/mcp/clients")),
    remove: async (clientId) => void (await call("DELETE", `/v1/mcp/clients/${encodeURIComponent(clientId)}`)),
    createCode: async (): Promise<NewCode> => {
      const made = (await call("POST", "/v1/mcp/codes")) as { client?: unknown; code?: unknown } | null;
      const client = PairedClientSchema.parse(made?.client);
      if (client.mode !== "local" || typeof made?.code !== "string" || made.code === "") throw new Error("The server made no access code");
      return { client, code: made.code };
    },
  };
}
