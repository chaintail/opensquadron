import { PairedClientListSchema } from "@opensquadron/contracts";
import { MCP_ENDPOINT_PATH, OAuthProtectedResourceMetadataSchema, OAUTH_PATHS } from "@opensquadron/contracts/agentic";
import type { MemberFetch } from "../connect/memberSession.ts";
import type { McpClient } from "./client.ts";

const clientId = /^[A-Za-z0-9_-]{43}$/;
const unavailable = () => new Error("The connection could not be verified.");

async function json(response: Response): Promise<unknown> {
  if (response.status !== 200 || response.redirected || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
    throw unavailable();
  }
  return response.json();
}

/** Public discovery carries no member session. Check the exact origin before recommending it. */
export async function verifyEndpoint(origin: string, signal: AbortSignal, request: MemberFetch = fetch) {
  const url = origin + OAUTH_PATHS.protectedResource;
  const response = await request(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
  });
  const metadata = OAuthProtectedResourceMetadataSchema.parse(await json(response));
  if (metadata.resource !== origin + MCP_ENDPOINT_PATH || !metadata.scopes_supported.includes("read") ||
    !metadata.bearer_methods_supported.includes("header") ||
    metadata.authorization_servers.some(server => server !== origin)) throw unavailable();
  return metadata.resource;
}

export function serverClient(origin: string, wallet: string, request: MemberFetch): McpClient {
  const base = origin + "/v1/mcp/clients";
  return {
    async list(signal) {
      const rows = PairedClientListSchema.parse(await json(await request(base, { method: "GET", ...(signal && { signal }) })));
      const ids = new Set<string>();
      for (const row of rows) {
        if (row.key !== wallet || row.mode !== "oauth" || !clientId.test(row.clientId) || ids.has(row.clientId)) {
          throw unavailable();
        }
        ids.add(row.clientId);
      }
      return rows;
    },
    async remove(id) {
      if (!clientId.test(id)) throw unavailable();
      const reply = await request(base + "/" + id, { method: "DELETE" });
      if (reply.redirected || reply.status !== 204) throw unavailable();
    },
  };
}
