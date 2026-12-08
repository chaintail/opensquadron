import type { Request } from "express";
import { normalizeIpLiteral } from "./config.ts";

/** The direct TCP peer, normalised (IPv4-mapped IPv6 unwrapped). */
export function peerAddress(req: Request): string {
  const raw = req.socket.remoteAddress ?? "local";
  return normalizeIpLiteral(raw) ?? raw;
}

/**
 * The rate-limit identity of a request: the Cloudflare `CF-Connecting-IP` header when, and only
 * when, the direct peer is the configured `TRUSTED_PROXY_PEER`; otherwise the direct peer. A client
 * that reaches the server any other way cannot choose its own identity by sending the header.
 */
export function clientAddress(req: Request, trustedProxyPeer: string | undefined): string {
  const peer = peerAddress(req);
  if (trustedProxyPeer !== undefined && peer === trustedProxyPeer) {
    const header = req.get("cf-connecting-ip");
    if (header !== undefined) {
      const ip = normalizeIpLiteral(header);
      if (ip !== null) return ip;
    }
  }
  return peer;
}
