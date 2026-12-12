import { SessionResponseSchema } from "@opensquadron/contracts";
import { decodeBase58, isAddress } from "../../app/address.ts";
import { requestVerifiedSignature, SigningNetworkError } from "../../app/cluster.ts";
import type { Network, Settings } from "../../app/settings.ts";
import { encodeBase58, verifyEd25519 } from "../sign/intent.ts";

export type MemberFetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface MemberOrigin { app: string; server: string }
export type MemberOff = "unset" | "custom" | "insecure";
export type MemberDestination = { ok: true; origin: MemberOrigin } | { ok: false; reason: MemberOff };
export const memberLifetime = 10 * 60_000;

function origin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (value !== url.origin && value !== url.origin + "/") return;
    if (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) {
      return url.origin;
    }
  } catch { /* An invalid deployment cannot receive proofs. */ }
  return undefined;
}

/** RPC settings are user-editable. A browser sign-in can go only to this app or its build-time API. */
export function memberDestination(appUrl: string, serverUrl: string, configuredUrl: string): MemberDestination {
  if (!serverUrl) return { ok: false, reason: "unset" };
  const app = origin(appUrl), server = origin(serverUrl);
  if (!app || !server) return { ok: false, reason: "insecure" };
  if (server !== app && server !== origin(configuredUrl)) return { ok: false, reason: "custom" };
  if (new URL(app).protocol !== new URL(server).protocol) return { ok: false, reason: "insecure" };
  return { ok: true, origin: Object.freeze({ app, server }) };
}

const reasons = {
  changed: "Your wallet or connection changed. Review the request again.",
  expired: "This request expired. Open a fresh sign-in request.",
  wallet: "The wallet didn’t sign. You can try again when you’re ready.",
  signature: "The signature didn’t match this account and message. Reconnect the wallet before trying again.",
  refused: "The server declined this sign-in. Check the network and your device clock.",
  busy: "Too many sign-in attempts. Wait a minute before trying again.",
  unavailable: "Couldn’t reach member services. Check your connection and try again.",
  invalid: "The server returned an unexpected session. No session was opened.",
  endpoint: "This request is outside the approved member service.",
} as const;

export class MemberSessionError extends Error {
  readonly reason: keyof typeof reasons;
  constructor(reason: keyof typeof reasons) {
    super(reasons[reason]);
    this.name = "MemberSessionError";
    this.reason = reason;
  }
}

type Exchange = {
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
  current: () => boolean;
  signal: AbortSignal;
  onEnd: () => void;
  request?: typeof fetch;
};
export interface ActiveMember {
  readonly fetcher: MemberFetch;
  readonly expiresAt: number;
  close(): void;
}
export interface MemberReview {
  readonly wallet: string;
  readonly network: Network;
  readonly origin: MemberOrigin;
  readonly message: string;
  readonly expiresAt: number;
  exchange(input: Exchange): Promise<ActiveMember>;
}

function exactResponse(response: Response, url: string): boolean {
  return !response.redirected && response.type !== "opaqueredirect" && (!response.url || response.url === url);
}

const privacy = {
  credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
  mode: "cors", keepalive: false,
} as const;

/** The only object entrusted to feature clients. Even a retained callback expires with this grant. */
function activeMember(server: string, token: string, expiresAt: number,
  { current, signal, onEnd, request = globalThis.fetch }: Exchange): ActiveMember {
  const lifetime = new AbortController();
  const close = () => {
    if (lifetime.signal.aborted) return;
    token = "";
    signal.removeEventListener("abort", close);
    clearTimeout(timer);
    lifetime.abort();
    onEnd();
  };
  const timer = setTimeout(close, Math.max(0, expiresAt - Date.now()));
  signal.addEventListener("abort", close, { once: true });
  const check = () => {
    if (signal.aborted || !token || Date.now() >= expiresAt || !current()) {
      close();
      throw new MemberSessionError("expired");
    }
  };
  const fetcher: MemberFetch = async (url, init = {}) => {
    check();
    let path: URL;
    try { path = new URL(url); } catch { throw new MemberSessionError("endpoint"); }
    if (path.origin !== server || !url.startsWith(server + "/v1/") || url !== path.href ||
      path.username || path.password || path.hash || /%2e|%2f|%5c/i.test(path.pathname) ||
      !/^\/v1\/(?:devices|notify\/telegram|squadrons|mcp)(?:\/|$)/.test(path.pathname) ||
      path.pathname === "/v1/notify/telegram/webhook") throw new MemberSessionError("endpoint");
    const headers = new Headers(init.headers);
    headers.delete("cookie");
    headers.delete("proxy-authorization");
    headers.set("Authorization", "Bearer " + token);
    const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000), ...(init.signal ? [init.signal] : [])]);
    deadline.throwIfAborted();
    check();
    let response: Response;
    try { response = await request(url, { ...init, ...privacy, headers, signal: deadline }); }
    catch {
      check();
      deadline.throwIfAborted();
      throw new MemberSessionError("unavailable");
    }
    check();
    deadline.throwIfAborted();
    if (!exactResponse(response, url)) throw new MemberSessionError("endpoint");
    if (response.status === 401) close();
    return response;
  };
  check();
  return Object.freeze({ fetcher, expiresAt, close });
}

/** Generate exactly the bytes shown for review. One hold consumes one proof, including refusals. */
export function prepareMemberReview(settings: Settings, wallet: string, appUrl: string, configuredUrl: string): MemberReview {
  const destination = memberDestination(appUrl, settings.serverUrl, configuredUrl);
  if (!destination.ok || !isAddress(wallet)) throw new MemberSessionError("endpoint");
  const { origin } = destination;
  const { network } = settings;
  const issued = Date.now(), expiresAt = issued + memberLifetime;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
  const message = [
    new URL(origin.app).host + " wants you to sign in with your Solana account:", wallet, "",
    "Sign in to OpenSquadron for member services at " + origin.server + " in this tab.", "",
    "URI: " + origin.app + "/", "Version: 1", "Chain ID: " + (network === "mainnet-beta" ? "mainnet" : "devnet"),
    "Nonce: " + nonce, "Issued At: " + new Date(issued).toISOString(), "Expiration Time: " + new Date(expiresAt).toISOString(),
  ].join("\n");
  let used = false;
  return Object.freeze({
    wallet, network, origin, message, expiresAt,
    async exchange(input: Exchange) {
      const { request = globalThis.fetch, signal } = input;
      if (used) throw new MemberSessionError("expired");
      used = true;
      const check = () => {
        if (signal.aborted || !input.current()) throw new MemberSessionError("changed");
        if (Date.now() < issued - 30_000 || Date.now() >= issued + 4 * 60_000) throw new MemberSessionError("expired");
      };
      check();
      const bytes = new TextEncoder().encode(message);
      let signed: Uint8Array;
      try {
        signed = await requestVerifiedSignature(settings, () => { check(); return true; },
          () => input.signMessage(bytes.slice()), request);
      } catch (error) {
        if (error instanceof SigningNetworkError || error instanceof MemberSessionError) throw error;
        throw new MemberSessionError("wallet");
      }
      check();
      const signature = signed instanceof Uint8Array && signed.length === 64 ? new Uint8Array(signed) : null;
      if (!signature || !verifyEd25519(signature, bytes, decodeBase58(wallet)!)) throw new MemberSessionError("signature");
      const url = origin.server + "/v1/session";
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      let response: Response;
      try {
        response = await request(url, {
          ...privacy, method: "POST", signal: timeout,
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ address: wallet, message, signature: encodeBase58(signature) }),
        });
      } catch { throw new MemberSessionError("unavailable"); }
      check();
      if (!exactResponse(response, url)) throw new MemberSessionError("endpoint");
      if (response.status === 429) throw new MemberSessionError("busy");
      if (response.status >= 500 || timeout.aborted) throw new MemberSessionError("unavailable");
      if (response.status !== 200) throw new MemberSessionError("refused");
      let raw: string;
      try {
        if (Number(response.headers.get("content-length")) > 2048) throw new Error();
        raw = await response.text();
      } catch { throw new MemberSessionError("invalid"); }
      check();
      if (timeout.aborted || raw.length > 2048) throw new MemberSessionError("invalid");
      let body: unknown;
      try { body = JSON.parse(raw); } catch { throw new MemberSessionError("invalid"); }
      const parsed = SessionResponseSchema.strict().safeParse(body);
      if (!parsed.success || parsed.data.address !== wallet || !/^[A-Za-z0-9_-]{43}$/.test(parsed.data.token)
        || !Number.isSafeInteger(parsed.data.expiresAt) || parsed.data.expiresAt > expiresAt || parsed.data.expiresAt <= Date.now()) {
        throw new MemberSessionError("invalid");
      }
      return activeMember(origin.server, parsed.data.token, parsed.data.expiresAt, input);
    },
  });
}
