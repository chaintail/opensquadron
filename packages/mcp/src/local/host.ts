/**
 * Local-mode hosting: one principal, the read scope, stdio or a bearer-token HTTP listener.
 *
 * Nothing here reaches a signing path. The principal is read-only; draft and submit tools are held
 * back by scope before any handler runs.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MCP_ENDPOINT_PATH } from "@opensquadron/contracts/agentic";
import type { McpPrincipal } from "@opensquadron/contracts/agentic";
import type { Address } from "@opensquadron/contracts";
import { createMcpToolRegistry } from "../tools/server.ts";
import type { ToolHandlers } from "../tools/index.ts";
import { LOCAL_TOKEN_MIN_LENGTH } from "./index.ts";
import { recordingFor } from "./source.ts";

export const LOCAL_CHALLENGE = 'Bearer realm="opensquadron-local"';
const MAX_BODY_BYTES = 64 * 1024;

export interface LocalHostOptions {
  handlers: ToolHandlers;
  /** The squadrons the session may name, each with the member keys allowed to see it. */
  members(multisig: Address): Promise<readonly Address[]>;
  /** The member key this session speaks for. */
  member: Address;
}

/** Builds the protocol server factory for local mode: read scope only, membership checked per call. */
export function createLocalHost(options: LocalHostOptions) {
  const principal: McpPrincipal = { key: options.member, scopes: ["read"], mode: "local" };
  const registry = createMcpToolRegistry({
    handlers: options.handlers,
    async assertAccess(who, multisig) {
      const keys = await options.members(multisig as Address);
      if (!keys.includes(who.key)) throw new Error("Squadron membership is required");
    },
  }, { mode: "local", recording: recordingFor(options.handlers) });
  return { get principal() { return structuredClone(principal); }, createServer: () => registry.createServer(principal) };
}
export type LocalHost = ReturnType<typeof createLocalHost>;

/** Serves one MCP client on this process's stdin and stdout until it disconnects. */
export async function serveLocalStdio(host: LocalHost, signal?: AbortSignal): Promise<void> {
  const server = host.createServer();
  const transport = new StdioServerTransport();
  const closed = new Promise<void>(resolve => { transport.onclose = resolve; });
  const stop = () => { void transport.close(); };
  // The SDK watches data and errors, but a child process also needs to handle immediate EOF.
  process.stdin.once("end", stop);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await server.connect(transport);
    if (process.stdin.readableEnded || signal?.aborted) stop();
    await closed;
  } finally {
    process.stdin.off("end", stop);
    signal?.removeEventListener("abort", stop);
    await server.close();
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time comparison of an Authorization header against the configured token. */
export function checkBearer(header: string | undefined, token: string): boolean {
  const match = header === undefined ? null : /^Bearer ([^\s]+)$/.exec(header);
  const supplied = match?.[1] ?? "";
  // Digests have equal length, so the comparison reveals nothing about the token's length.
  const equal = timingSafeEqual(digest(supplied), digest(token));
  return match !== null && equal;
}

export function validateLocalToken(token: string) {
  if (token.length < LOCAL_TOKEN_MIN_LENGTH || token.length > 1024 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error(`Use a private bearer token with at least ${LOCAL_TOKEN_MIN_LENGTH} characters and no spaces.`);
  }
}

export interface LocalHttpOptions {
  host: LocalHost;
  token: string;
  bindHost: string;
  port: number;
  /** One more origin allowed, for a listener behind a proxy. */
  origin?: string;
}
export interface LocalHttp {
  url: string;
  server: HttpServer;
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      throw Object.assign(new Error("Body too large"), { status: 413 });
    }
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw Object.assign(new Error("Malformed body"), { status: 400 }); }
}

/** A stateless bearer-token listener at /mcp, bound to one address; each POST gets a fresh protocol server. */
export async function startLocalHttp(options: LocalHttpOptions): Promise<LocalHttp> {
  const { token, bindHost, host, origin } = options;
  validateLocalToken(token);
  if (bindHost !== "localhost" && !isIP(bindHost)) throw new Error("Use localhost or a local IP address.");
  const proxy = origin === undefined ? undefined : new URL(origin);
  if (proxy && (proxy.origin !== origin || !["https:", "http:"].includes(proxy.protocol))) throw new Error("Invalid proxy origin.");
  let allowedOrigins = new Set<string>();
  let allowedHosts = new Set<string>();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url !== MCP_ENDPOINT_PATH) { send(res, 404, { error: "not_found" }); return; }
    // A page in a browser must not be able to reach a loopback listener through a rebinding name.
    if (req.headersDistinct.host?.length !== 1 || !allowedHosts.has(req.headers.host ?? "")
      || (req.headers.origin !== undefined && (req.headersDistinct.origin?.length !== 1 || !allowedOrigins.has(req.headers.origin)))) {
      send(res, 403, { error: "access_denied" }); return;
    }
    if (req.method !== "POST") { send(res, 405, { error: "method_not_allowed" }, { Allow: "POST" }); return; }
    if (req.headersDistinct.authorization?.length !== 1 || !checkBearer(req.headers.authorization, token)) {
      send(res, 401, { error: "invalid_token" }, { "WWW-Authenticate": LOCAL_CHALLENGE }); return;
    }
    if (req.headersDistinct["content-type"]?.length !== 1 || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      send(res, 415, { error: "unsupported_media_type" }); return;
    }
    let body: unknown;
    try { body = await readBody(req); } catch (error) {
      send(res, (error as { status?: number }).status ?? 400, { error: "invalid_request" }); return;
    }
    if (Array.isArray(body)) {
      send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one MCP message per request." } }); return;
    }
    const server = host.createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    let closed = false;
    const close = () => { if (!closed) { closed = true; void transport.close(); void server.close(); } };
    res.setHeader("Cache-Control", "no-store");
    res.once("close", close);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      close();
      if (!res.headersSent) send(res, 500, { error: "server_error" });
    }
  };
  const http = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: "server_error" });
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port, bindHost, () => { http.off("error", reject); resolve(); });
  });
  const { port } = http.address() as AddressInfo;
  const shown = isIP(bindHost) === 6 ? `[${bindHost}]` : bindHost;
  const names = new Set([shown, "127.0.0.1", "localhost", "[::1]"]);
  allowedHosts = new Set([...names].map(n => `${n}:${port}`));
  allowedOrigins = new Set([...names].map(n => `http://${n}:${port}`));
  if (proxy) { allowedOrigins.add(proxy.origin); allowedHosts.add(proxy.host); }
  let closing: Promise<void> | undefined;
  return {
    url: `http://${shown}:${port}${MCP_ENDPOINT_PATH}`, server: http,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      http.close(e => e ? reject(e) : resolve());
      http.closeAllConnections();
    }),
  };
}
