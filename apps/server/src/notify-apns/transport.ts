import { connect, sensitiveHeaders } from "node:http2";
import type { ClientHttp2Session, ClientHttp2Stream, SecureClientSessionOptions } from "node:http2";
import { randomUUID } from "node:crypto";

const origins = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
} as const;
export type Environment = keyof typeof origins;
export interface Post {
  target: string;
  topic: string;
  bearer: string;
  collapse: string;
  expiration: number;
  body: string;
}
export interface Response {
  status: number;
  reason?: string;
  timestamp?: number;
  retryAfterMs?: number;
}
export interface Transport {
  send(post: Post): Promise<Response>;
  close(): void;
}
export type Dial = (origin: string, options: SecureClientSessionOptions) => ClientHttp2Session;
const transportFailure = () => new Error("APNs transport unavailable");

// A provider owns one reusable TLS session for one environment, team and topic.
export function transport(environment: Environment, dial: Dial = connect): Transport {
  const origin = origins[environment];
  if (!origin) throw transportFailure();
  let session: ClientHttp2Session | undefined;
  let closed = false;
  let active = 0;
  function connection() {
    if (session && !session.closed && !session.destroyed) return session;
    const client = dial(origin, { minVersion: "TLSv1.2", rejectUnauthorized: true });
    const detach = () => { if (client === session) session = undefined; };
    client.on("error", () => { detach(); client.destroy(); });
    client.once("close", detach);
    client.once("goaway", () => { detach(); client.close(); });
    client.unref();
    session = client;
    return client;
  }
  return {
    close() {
      closed = true;
      session?.destroy();
      session = undefined;
    },
    async send(post: Post): Promise<Response> {
      if (closed || active >= 16 || Buffer.byteLength(post.body) > 4096) throw transportFailure();
      active++;
      try {
        return await new Promise<Response>((resolve, reject) => {
          let stream: ClientHttp2Stream | undefined;
          let client: ClientHttp2Session | undefined;
          let done = false;
          const fail = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reject(transportFailure());
            stream?.destroy();
          };
          // Bound connection setup and the entire stream, including a peer that never completes a response.
          const timer = setTimeout(() => {
            fail();
            if (client?.connecting) client.destroy();
          }, 10_000);
          timer.unref();
          try {
            client = connection();
            stream = client.request({
              ":method": "POST", ":path": "/3/device/" + post.target,
              "authorization": "bearer " + post.bearer, "apns-topic": post.topic,
              "apns-push-type": "alert", "apns-priority": "5", "apns-id": randomUUID(),
              "apns-expiration": String(post.expiration), "apns-collapse-id": post.collapse,
              "content-type": "application/json", "content-length": Buffer.byteLength(post.body),
              [sensitiveHeaders]: [":path", "authorization", "apns-collapse-id", "apns-id", "apns-expiration"],
            });
            let status = 0, size = 0;
            let retryAfterMs: number | undefined;
            const chunks: Buffer[] = [];
            stream.on("error", fail).once("aborted", fail).once("close", fail);
            stream.once("response", headers => {
              status = headers[":status"] ?? 0;
              const retry = headers["retry-after"];
              if (typeof retry === "string" && /^\d{1,9}$/.test(retry)) retryAfterMs = Number(retry) * 1000;
            });
            stream.on("data", (data: Buffer) => {
              size += data.length;
              if (size > 4096) fail();
              else chunks.push(data);
            });
            stream.once("end", () => {
              if (done) return;
              if (!Number.isInteger(status) || status < 100 || status > 599 || (status === 200 && size)) return fail();
              let reason: string | undefined;
              let timestamp: number | undefined;
              if (size) {
                try {
                  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                  if (typeof data?.reason === "string") reason = data.reason;
                  if (Number.isSafeInteger(data?.timestamp) && data.timestamp > 0) timestamp = data.timestamp;
                } catch { /* HTTP status still determines backoff. Discard the response body. */ }
              }
              clearTimeout(timer);
              done = true;
              resolve({ status, reason, timestamp, retryAfterMs });
            });
            stream.end(post.body);
          } catch { fail(); }
        });
      } finally { active--; }
    },
  };
}
