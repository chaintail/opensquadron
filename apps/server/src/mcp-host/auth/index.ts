import { SessionRequestSchema } from "@opensquadron/contracts";
import type { Address } from "@opensquadron/contracts";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import type { ErrorRequestHandler, Request, Response } from "express";
import Provider, { errors } from "oidc-provider";
import {
  MCP_ENDPOINT_PATH, MCP_SCOPES, OAUTH_PATHS, OAuthClientRegistrationRequestSchema,
  draftPath,
} from "@opensquadron/contracts/agentic";
import type {
  DraftCard, DraftRequest, McpPrincipal, McpScope, OAuthAuthorizationServerMetadata,
  OAuthClientRegistration, OAuthProtectedResourceMetadata, SubmitProposalInput, SubmitProposalResult,
} from "@opensquadron/contracts/agentic";
import { Auth } from "../../core/auth.ts";
import { clientAddress } from "../../core/client-ip.ts";
import type { CoreServices } from "../../core/app.ts";
import { address, createAccess, McpAuthError } from "./access.ts";
import type { AccessOptions } from "./access.ts";
import { ConfirmCodeStore } from "./confirm.ts";
import { AuthStore, digest, secret } from "./store.ts";
import { mountClientManagement } from "./clients.ts";
import { loginPage, styleSource } from "./page.ts";

export { McpAuthError } from "./access.ts";
export { ConfirmCodeStore } from "./confirm.ts";
export { AuthStore } from "./store.ts";

interface ConfirmationBinding {
  confirmationScope: string;
  assertCurrent(): void;
}

export interface McpAuthOptions extends AccessOptions {
  /** Public origin only; HTTPS except for loopback development. Never infer this from request headers. */
  issuer: string;
  /** Persistent, externally provisioned cookie signing secrets, newest first. */
  cookieKeys: string[];
  /** Enable only behind an edge that replaces untrusted Forwarded / X-Forwarded-* headers. */
  trustProxy?: boolean;
  now?: () => number;
}

function origin(value: string): string {
  const url = new URL(value);
  if (url.origin !== value || url.username || url.password || (url.protocol !== "https:"
    && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error("MCP issuer must be an HTTPS origin (HTTP is allowed on loopback).");
  }
  return url.origin;
}

function scopes(value: unknown): McpScope[] {
  if (typeof value !== "string" || !/^(?:read|write)(?: (?:read|write))*$/.test(value)) {
    throw new McpAuthError(400, "invalid_scope", "Choose read or write permission.");
  }
  return [...new Set(value.split(" "))] as McpScope[];
}

function redirectUri(value: string): boolean {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash
    && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
}

/** SRV-06 mounts router at '/', before core's notFound handler and before body parsers on provider paths. */
export function createMcpAuth(core: CoreServices, options: McpAuthOptions) {
  const issuer = origin(options.issuer);
  if (!options.cookieKeys.length || options.cookieKeys.some(key => Buffer.byteLength(key) < 32)) {
    throw new Error("MCP cookie keys must each contain at least 32 bytes.");
  }
  const now = options.now ?? Date.now;
  const resource = `${issuer}${MCP_ENDPOINT_PATH}`;
  const store = new AuthStore(core.store.db, now);
  const access = createAccess(options);
  const confirmations = new ConfirmCodeStore(store);
  const siws = new Auth({ ...core.config, siwsOrigin: issuer }, core.store, options.readMember, now);
  const provider = new Provider(issuer, {
    adapter: store.adapter,
    jwks: store.jwks(),
    cookies: { keys: options.cookieKeys, short: { sameSite: "lax" }, long: { sameSite: "lax" } },
    clients: [],
    clientDefaults: { id_token_signed_response_alg: "ES256", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] },
    responseTypes: ["code"],
    scopes: [...MCP_SCOPES],
    pkce: { required: () => true },
    features: {
      devInteractions: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { scope: "read write", audience: resource, accessTokenFormat: "opaque", accessTokenTTL: 900 };
        },
      },
      revocation: { enabled: true },
    },
    routes: { authorization: OAUTH_PATHS.authorize, token: OAUTH_PATHS.token, revocation: "/oauth/revoke" },
    interactions: { url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}` },
    findAccount: (_ctx, id) => ({ accountId: id, claims: () => ({ sub: id }) }),
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed("refresh_token"),
    rotateRefreshToken: true,
    expiresWithSession: () => false,
    ttl: { AccessToken: 900, AuthorizationCode: 60, Interaction: 300, Grant: 86_400, RefreshToken: 86_400, Session: 86_400 },
    extraTokenClaims: async (_ctx, token) => {
      if (!("grantId" in token) || !("accountId" in token)) throw new errors.AccessDenied();
      const bound = store.db.prepare("SELECT multisig FROM mcp_grants WHERE id = ?").get(token.grantId ?? "");
      if (!bound || !token.accountId) throw new errors.AccessDenied("The wallet connection has expired.");
      try {
        await access.member(token.accountId, bound.multisig as Address);
        if (token.scopes.has("write")) await access.activeAgent(bound.multisig as Address);
      } catch { throw new errors.AccessDenied("The requested squadron permissions are no longer available."); }
      return {};
    },
    renderError: (ctx, out) => { ctx.type = "application/json"; ctx.body = { error: out.error, error_description: "The wallet connection could not be completed." }; },
  });
  provider.proxy = options.trustProxy ?? false;
  const router = express.Router();
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff"); next();
  });
  mountClientManagement(router, core, store);
  router.get(OAUTH_PATHS.protectedResource, (_req, res) => {
    // MCP clients can request every advertised resource scope by default. Only a
    // separate, explicit write request should present the agent permission.
    res.json({ resource, authorization_servers: [issuer], scopes_supported: ["read"], bearer_methods_supported: ["header"], resource_name: "OpenSquadron" } satisfies OAuthProtectedResourceMetadata);
  });
  router.get(OAUTH_PATHS.authorizationServer, (_req, res) => {
    res.json({
      issuer, authorization_endpoint: `${issuer}${OAUTH_PATHS.authorize}`, token_endpoint: `${issuer}${OAUTH_PATHS.token}`,
      registration_endpoint: `${issuer}${OAUTH_PATHS.register}`, scopes_supported: [...MCP_SCOPES],
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
    } satisfies OAuthAuthorizationServerMetadata);
  });
  const limit = (req: Request, label: string, max: number) => {
    store.prune();
    const peer = clientAddress(req, core.config.trustedProxyPeer);
    const result = core.store.rateLimit(`mcp:${label}:${peer}`, max, 60_000, now());
    if (!result.allowed) throw new McpAuthError(429, "slow_down", "Too many connection attempts. Try again shortly.");
  };
  router.post(OAUTH_PATHS.register, express.json({ limit: "8kb" }), async (req, res) => {
    limit(req, "register", 10);
    const result = OAuthClientRegistrationRequestSchema.strict().safeParse(req.body);
    if (!result.success || result.data.redirect_uris.length > 10 || !result.data.redirect_uris.every(redirectUri)
      || (result.data.scope !== undefined && scopes(result.data.scope).length === 0)) {
      throw new McpAuthError(400, "invalid_client_metadata", "Register a public client with HTTPS callback URLs.");
    }
    const input = result.data;
    const registration: OAuthClientRegistration = {
      client_id: secret(), client_id_issued_at: Math.floor(now() / 1000), redirect_uris: input.redirect_uris,
      ...(input.client_name === undefined ? {} : { client_name: input.client_name }),
      token_endpoint_auth_method: "none", grant_types: input.grant_types ?? ["authorization_code", "refresh_token"], response_types: ["code"],
    };
    if (!registration.grant_types.includes("authorization_code") || input.response_types?.length === 0) {
      throw new McpAuthError(400, "invalid_client_metadata", "Authorization code flow is required.");
    }
    const metadata = { ...registration, application_type: "web" as const, scope: input.scope ?? "read write" };
    await provider.Client.validate(metadata);
    await store.adapter("Client").upsert(registration.client_id, metadata);
    res.status(201).json(registration);
  });
  router.get("/oauth/assets/login.js", (_req, res) => {
    res.type("text/javascript").sendFile(fileURLToPath(new URL("./login.js", import.meta.url)));
  });
  router.get("/oauth/interaction/:uid", async (req, res) => {
    limit(req, "login", 30);
    const interaction = await provider.interactionDetails(req, res);
    if (interaction.uid !== req.params.uid) throw new McpAuthError(400, "invalid_request", "This wallet connection has expired.");
    const requested = scopes(interaction.params.scope ?? "read");
    const client = await provider.Client.find(String(interaction.params.client_id));
    const csrf = secret();
    store.db.prepare(`INSERT INTO mcp_login (uid, csrf_hash, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET csrf_hash=excluded.csrf_hash, expires_at=excluded.expires_at, address=NULL, message=NULL, multisig=NULL`)
      .run(interaction.uid, digest(csrf), now() + 300_000);
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'self'; style-src ${styleSource}; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
    const destination = new URL(String(interaction.params.redirect_uri)).origin;
    res.type("html").send(loginPage(interaction.uid, csrf, client?.clientName ?? "Wallet connection", requested, String(interaction.params.client_id), destination));
  });
  const login = async (req: Request, res: Response) => {
    limit(req, "proof", 20);
    if (req.get("origin") !== issuer) throw new McpAuthError(403, "access_denied", "Open the wallet connection on its original page.");
    const interaction = await provider.interactionDetails(req, res);
    if (interaction.uid !== req.params.uid || typeof req.body?.csrf !== "string") throw new McpAuthError(400, "invalid_request", "This wallet connection has expired.");
    const record = store.db.prepare("SELECT * FROM mcp_login WHERE uid = ? AND csrf_hash = ? AND expires_at > ?")
      .get(interaction.uid, digest(req.body.csrf), now());
    if (!record) throw new McpAuthError(403, "access_denied", "This wallet connection has expired.");
    return { interaction, record, requested: scopes(interaction.params.scope ?? "read") };
  };
  router.post("/oauth/interaction/:uid/challenge", express.json({ limit: "8kb" }), async (req, res) => {
    const { interaction, requested } = await login(req, res);
    const multisig = address(req.body.multisig);
    const key = address(req.body.address);
    await access.member(key, multisig);
    if (requested.includes("write")) await access.activeAgent(multisig);
    const nonce = randomBytes(24).toString("hex");
    const input = {
      domain: new URL(issuer).host, address: key,
      statement: `Connect to OpenSquadron with ${requested.join(" and ")} permission for squadron ${multisig}. Client: ${String(interaction.params.client_id)}.`,
      uri: `${issuer}/oauth/interaction/${interaction.uid}`, version: "1", chainId: core.config.siwsChainId,
      nonce, issuedAt: new Date(now()).toISOString(), expirationTime: new Date(now() + 300_000).toISOString(), requestId: interaction.uid,
    };
    const message = `${input.domain} wants you to sign in with your Solana account:\n${key}\n\n${input.statement}\n\nURI: ${input.uri}\nVersion: 1\nChain ID: ${input.chainId}\nNonce: ${nonce}\nIssued At: ${input.issuedAt}\nExpiration Time: ${input.expirationTime}\nRequest ID: ${input.requestId}`;
    const updated = store.db.prepare("UPDATE mcp_login SET address = ?, message = ?, multisig = ? WHERE uid = ? AND csrf_hash = ? AND expires_at > ?")
      .run(key, message, multisig, interaction.uid, digest(req.body.csrf), now());
    if (!updated.changes) throw new McpAuthError(403, "access_denied", "This wallet connection has expired.");
    res.json({ input, message });
  });
  router.post("/oauth/interaction/:uid/complete", express.json({ limit: "16kb" }), async (req, res) => {
    const { interaction, record, requested } = await login(req, res);
    // Accept exactly one outcome for this page. A cancellation can supersede a
    // pending wallet prompt, including during membership checks.
    function claim(deny: boolean) {
      const claimed = store.db.prepare(`DELETE FROM mcp_login WHERE uid = ? AND csrf_hash = ?
        AND expires_at > ? AND (? OR message = ?) RETURNING uid`)
        .get(interaction.uid, record.csrf_hash as string, now(), Number(deny), record.message as string | null);
      if (!claimed) throw new McpAuthError(403, "access_denied", "This wallet connection has already been completed.");
    }
    if ("decision" in req.body) {
      if (req.body.decision !== "deny" || Object.keys(req.body).length !== 2) {
        throw new McpAuthError(400, "invalid_request", "Choose one connection decision.");
      }
      claim(true);
      const redirect = await provider.interactionResult(req, res, {
        error: "access_denied", error_description: "Connection declined.",
      }, { mergeWithLastSubmission: false });
      res.json({ redirect });
      return;
    }
    const proof = SessionRequestSchema.safeParse(req.body.proof);
    if (!proof.success || proof.data.address !== record.address || proof.data.message !== record.message) {
      throw new McpAuthError(401, "access_denied", "The wallet proof does not match this connection.");
    }
    // Reuse core's Ed25519, domain, chain, freshness and replay checks; no bearer session leaves this flow.
    const session = siws.exchange(proof.data);
    core.store.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(digest(session.token));
    await access.member(session.address, record.multisig as Address);
    if (requested.includes("write")) await access.activeAgent(record.multisig as Address);
    claim(false);
    const grant = new provider.Grant({ accountId: session.address, clientId: String(interaction.params.client_id) });
    grant.addOIDCScope(requested.join(" "));
    grant.addResourceScope(resource, requested.join(" "));
    const grantId = await grant.save();
    store.db.prepare("INSERT INTO mcp_grants VALUES (?, ?)").run(grantId, record.multisig as string);
    store.db.prepare("INSERT INTO mcp_activity (grant_id, paired_at) VALUES (?, ?)").run(grantId, now());
    // Fetch submits the proof; the browser then navigates to the provider's first-party resume URL.
    const redirect = await provider.interactionResult(req, res, {
      login: { accountId: session.address, amr: ["siws"] }, consent: { grantId },
    }, { mergeWithLastSubmission: false });
    res.json({ redirect });
  });
  router.get(OAUTH_PATHS.authorize, (req, _res, next) => {
    limit(req, "authorize", 30);
    scopes(req.query.scope ?? "read");
    if (req.query.code_challenge_method !== "S256" || typeof req.query.code_challenge !== "string"
      || !/^[A-Za-z0-9_-]{43}$/.test(req.query.code_challenge)) {
      throw new McpAuthError(400, "invalid_request", "PKCE S256 is required.");
    }
    const url = new URL(req.url, issuer);
    url.searchParams.set("scope", String(req.query.scope ?? "read"));
    if (!url.searchParams.has("resource")) url.searchParams.set("resource", resource);
    // Every connection shows consent and binds a squadron, including when an old browser session exists.
    url.searchParams.set("prompt", "login");
    req.url = `${url.pathname}${url.search}`;
    next();
  });
  const callback = provider.callback();
  router.use((req, res, next) => {
    // Expose only our OAuth surface, never the provider's development or OIDC endpoints.
    if (![OAUTH_PATHS.authorize, OAUTH_PATHS.token, "/oauth/revoke"].some(path => req.path === path || req.path.startsWith(`${path}/`))) { next(); return; }
    if ((req.path === OAUTH_PATHS.authorize || req.path.startsWith(`${OAUTH_PATHS.authorize}/`)) && req.method !== "GET") {
      res.setHeader("Allow", "GET");
      res.status(405).json({ error: "invalid_request", error_description: "Use GET for authorization." });
      return;
    }
    if (req.path === OAUTH_PATHS.token || req.path === "/oauth/revoke") limit(req, "token", 30);
    callback(req, res);
  });
  const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.headersSent) return;
    const known = error instanceof McpAuthError;
    const status = known ? error.status
      : error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode
      : error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : 500;
    res.status(status >= 400 && status < 600 ? status : 400).json({
      error: known ? error.code : "invalid_request", error_description: known ? error.message : "The wallet connection could not be completed.",
    });
  };
  router.use(errorHandler);

  async function connection(header: string | undefined) {
    const match = /^Bearer ([A-Za-z0-9_-]{20,256})$/i.exec(header ?? "");
    const token = match ? await provider.AccessToken.find(match[1]!) : undefined;
    if (!token || token.isExpired || !token.accountId || token.aud !== resource
      || !token.grantId || !await provider.Grant.find(token.grantId)) {
      throw new McpAuthError(401, "invalid_token", "Connect your wallet to continue.");
    }
    const grant = token.grantId;
    const tokenId = token.jti ?? "";
    const clientId = token.clientId ?? "";
    if (!tokenId || !clientId) throw new McpAuthError(401, "invalid_token", "Connect your wallet to continue.");
    const principal: McpPrincipal = { key: token.accountId, scopes: scopes(token.scope), mode: "oauth" };
    function active() {
      const row = store.db.prepare(`SELECT b.multisig, json_extract(g.payload, '$.iat') AS issued
        FROM mcp_grants b JOIN mcp_oauth g ON g.model = 'Grant' AND g.id = b.id
        JOIN mcp_oauth t ON t.model = 'AccessToken' AND t.grant_id = g.id
        WHERE b.id = ? AND t.id = ? AND (g.expires_at IS NULL OR g.expires_at > ?)
          AND (t.expires_at IS NULL OR t.expires_at > ?) AND json_extract(g.payload, '$.accountId') = ?
          AND json_extract(g.payload, '$.clientId') = ?`)
        .get(grant, tokenId, now(), now(), principal.key, clientId);
      if (!row) throw new McpAuthError(401, "invalid_token", "Connect your wallet to continue.");
      return row;
    }
    const multisig = address(active().multisig);
    function check() {
      const row = active();
      if (row.multisig !== multisig) throw new McpAuthError(403, "access_denied", "Check the connected squadron.");
      return row;
    }
    return { principal, binding: {
      multisig, confirmationScope: digest(grant),
      assertCurrent() { check(); },
      recordCall() {
        const row = check();
        store.db.prepare(`INSERT INTO mcp_activity (grant_id, paired_at, last_call) VALUES (?, ?, ?)
          ON CONFLICT(grant_id) DO UPDATE SET last_call = excluded.last_call`).run(grant, Number(row.issued) * 1000, now());
      },
    } };
  }

  async function authenticate(header: string | undefined): Promise<McpPrincipal> {
    return (await connection(header)).principal;
  }

  async function draftResult(principal: McpPrincipal, card: DraftCard, binding?: ConfirmationBinding) {
    await access.assertAccess(principal, card.multisig, "read");
    binding?.assertCurrent();
    return confirmations.draftResult(principal, card, binding?.confirmationScope);
  }

  async function submitConfirmed(
    principal: McpPrincipal, input: SubmitProposalInput,
    submit: (request: DraftRequest) => Promise<SubmitProposalResult>,
    binding?: ConfirmationBinding,
  ): Promise<SubmitProposalResult> {
    if (!principal.scopes.includes("write")) throw new McpAuthError(403, "insufficient_scope", "Write permission is required to submit a proposal.");
    await access.member(principal.key, input.multisig);
    // Validate and burn the capability before any submission; concurrent requests cannot both proceed.
    binding?.assertCurrent();
    const { request, expiresAt, useAgent } = confirmations.consumeDetails(principal, input, binding?.confirmationScope);
    const wallet = (): SubmitProposalResult => ({
      outcome: "openInApp", multisig: input.multisig,
      link: core.config.siwsOrigin + draftPath(input.multisig, request) + "&expiresAt=" + expiresAt,
      reason: "Propose this draft with your wallet.",
    });
    // A wallet-only review cannot become an agent submission if the squadron
    // adds or enables an agent after the card was issued.
    if (!useAgent) return wallet();
    try { await access.activeAgent(input.multisig); }
    catch (error) {
      if (!(error instanceof McpAuthError) || error.code !== "insufficient_scope") throw error;
      return wallet();
    }
    binding?.assertCurrent();
    if (now() >= expiresAt) throw new McpAuthError(403, "invalid_confirmation", "The draft expired. Review a new draft.");
    return submit(request);
  }

  return { router, provider, authenticate, connection, assertAccess: access.assertAccess, draftResult, submitConfirmed,
    revokeGrant: async (id: string) => { await store.adapter("Grant").revokeByGrantId(id); },
    challenge: `Bearer resource_metadata="${issuer}${OAUTH_PATHS.protectedResource}", scope="read"`,
  };
}
