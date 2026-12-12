import { PairedClientListSchema } from "@opensquadron/contracts";
import type { Address, PairedClient, PairedClientScope } from "@opensquadron/contracts";
import type { Request, Router } from "express";
import type { CoreServices } from "../../core/app.ts";
import { McpAuthError } from "./access.ts";
import type { AuthStore } from "./store.ts";

// Grant metadata is selected separately from credentials. Access tokens, codes,
// their hashes and internal grant ids never enter a management response.
function connections(store: AuthStore, account: Address) {
  const rows = store.db.prepare(`
    SELECT g.id, json_extract(g.payload, '$.clientId') AS client,
      json_extract(g.payload, '$.openid.scope') AS scope,
      json_extract(g.payload, '$.iat') AS issued,
      json_extract(c.payload, '$.client_name') AS name,
      json_extract(c.payload, '$.redirect_uris[0]') AS redirect,
      a.paired_at, a.last_call
    FROM mcp_oauth g
    JOIN mcp_grants b ON b.id = g.id
    JOIN mcp_oauth c ON c.model = 'Client' AND c.id = json_extract(g.payload, '$.clientId')
    LEFT JOIN mcp_activity a ON a.grant_id = g.id
    WHERE g.model = 'Grant' AND json_extract(g.payload, '$.accountId') = ?
      AND (g.expires_at IS NULL OR g.expires_at > ?)
      AND EXISTS (SELECT 1 FROM mcp_oauth t WHERE t.grant_id = g.id
        AND t.model IN ('AccessToken', 'RefreshToken', 'AuthorizationCode')
        AND (t.expires_at IS NULL OR t.expires_at > ?)
        AND json_extract(t.payload, '$.consumed') IS NULL)
    ORDER BY coalesce(a.paired_at, json_extract(g.payload, '$.iat') * 1000) DESC, g.id
  `).all(account, store.now(), store.now());
  const clients = new Map<string, PairedClient>();
  for (const row of rows) {
    const clientId = String(row.client);
    const existing = clients.get(clientId);
    const scopes = String(row.scope).split(" ").filter((s): s is PairedClientScope => s === "read" || s === "write");
    const lastCallAt = row.last_call == null ? null : Number(row.last_call);
    if (existing) {
      existing.scopes = [...new Set([...existing.scopes, ...scopes])];
      if (lastCallAt !== null) existing.lastCallAt = Math.max(existing.lastCallAt ?? 0, lastCallAt);
      continue;
    }
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : new URL(String(row.redirect)).hostname;
    clients.set(clientId, { clientId, name, key: account, scopes, mode: "oauth",
      pairedAt: row.paired_at == null ? Number(row.issued) * 1000 : Number(row.paired_at), lastCallAt });
  }
  return PairedClientListSchema.parse([...clients.values()]);
}

function disconnect(store: AuthStore, account: Address, clientId: string) {
  // A client can be authorized several times for different squadrons.
  // Serialize lookup and revocation so a renewal cannot leave another token behind.
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const rows = store.db.prepare(`SELECT id FROM mcp_oauth WHERE model = 'Grant'
      AND json_extract(payload, '$.accountId') = ? AND json_extract(payload, '$.clientId') = ?`).all(account, clientId);
    for (const row of rows) store.revokeGrant(String(row.id));
    store.db.exec("COMMIT");
  } catch (error) { store.db.exec("ROLLBACK"); throw error; }
}

export function mountClientManagement(router: Router, core: CoreServices, store: AuthStore) {
  // Wallet ownership is enough for revocation. A former member must still be
  // able to disconnect an app, and an app's own credentials are never sufficient.
  function owner(req: Request) {
    try { return core.auth.authenticate(req.get("authorization")).address; }
    catch { throw new McpAuthError(401, "unauthorized", "Sign in with your wallet to manage connected apps."); }
  }
  router.get("/v1/mcp/clients", (req, res) => {
    res.json(connections(store, owner(req)));
  });
  router.delete("/v1/mcp/clients/:id", (req, res) => {
    const account = owner(req);
    if (!/^[A-Za-z0-9_-]{43}$/.test(req.params.id)) {
      throw new McpAuthError(400, "invalid_request", "Choose a connected app.");
    }
    disconnect(store, account, req.params.id);
    res.sendStatus(204);
  });
}
