import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

// Never copy URL components, upstream text, middleware exceptions or credentials into reports.
export class Fault extends Error {}
export function check(value: unknown, reason = "configuration"): asserts value {
  if (!value) throw new Fault(reason);
}
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function readConfig(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024);
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}
export function sha(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function endpoint(value: unknown, allowPath = false): string {
  check(typeof value === "string" && value.length <= 2048 && /^https?:\/\/[^\s\\#]+$/.test(value));
  const url = URL.parse(value);
  check(url && !url.username && !url.password && !value.split("/")[2]?.includes("@"));
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  check(url.protocol === "https:" || (url.protocol === "http:" && local));
  if (!allowPath) {
    check(/^https?:\/\/[^/?]+\/?$/.test(value));
    return url.origin;
  }
  return url.href;
}

type Content = "html" | "script" | "style" | "json" | "plain";
const limits = { html: 512 * 1024, script: 8 * 1024 ** 2, style: 1024 ** 2, json: 64 * 1024, plain: 256 };
const mime = {
  html: ["text/html"], script: ["text/javascript", "application/javascript"],
  style: ["text/css"], json: ["application/json"], plain: ["text/plain"],
};
export type Transport = (url: string, init: RequestInit) => Promise<Response>;
type Options = { signal: AbortSignal; fetcher: Transport; rpc?: string };

// A single deadline spans connection setup and consumption of *decoded* bytes, including chunked responses.
export async function request(url: string, content: Content, options: Options): Promise<Uint8Array> {
  const { signal, fetcher, rpc } = options;
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    signal.throwIfAborted();
    response = await fetcher(url, {
      redirect: "manual", signal, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      method: rpc === undefined ? "GET" : "POST", body: rpc,
      headers: { Accept: mime[content].join(", "), ...(rpc === undefined ? {} : { "Content-Type": "application/json" }) },
    });
    const { status, headers } = response;
    if (status === 401 || status === 403 || headers.get("cf-mitigated")?.toLowerCase() === "challenge"
      || /\/cdn-cgi\/access\/|\.cloudflareaccess\.com(?:\/|$)/i.test(headers.get("location") ?? "")) {
      throw new Fault("access-challenge");
    }
    check(!response.redirected && !(status >= 300 && status < 400), "redirect");
    check(status === 200, status === 429 ? "rate-limited" : "http-error");
    const type = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const length = headers.get("content-length");
    const max = type === "text/html" ? limits.html : limits[content];
    check(!length || (/^\d+$/.test(length) && Number(length) <= max), "too-large");
    check(response.body, "empty");
    const chunks: Uint8Array[] = [];
    let size = 0;
    reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.length;
      check(size <= max, "too-large");
      if (value.length) chunks.push(value);
    }
    check(size > 0, "empty");
    const bytes = Buffer.concat(chunks);
    if (type === "text/html" || bytes[0] === 60) {
      const head = bytes.toString("utf8", 0, 16 * 1024);
      check(!/\/cdn-cgi\/(?:access|challenge-platform)\/|cloudflare access|<title>\s*just a moment/i.test(head), "access-challenge");
      check(content === "html", "unexpected-html");
    }
    check(mime[content].includes(type), "content-type");
    return bytes;
  } catch (error) {
    if (signal.aborted) throw new Fault("timeout");
    throw error instanceof Fault ? error : new Fault("unreachable");
  } finally {
    if (reader) void reader.cancel().catch(() => {});
    else if (response?.body) void response.body.cancel().catch(() => {});
  }
}

export function decode(bytes: Uint8Array): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Fault("encoding"); }
}
export function json(bytes: Uint8Array): unknown {
  try { return JSON.parse(decode(bytes)); }
  catch { throw new Fault("invalid-json"); }
}
