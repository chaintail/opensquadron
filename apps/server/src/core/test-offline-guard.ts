/**
 * Offline test network guard (FIX-QA03C5).
 *
 * Automatically activates under `node --test` (`NODE_TEST_CONTEXT` set) unless live networking is
 * explicitly opted in via `OPENSQUADRON_ALLOW_LIVE_NETWORK=1`. Refuses any TCP/TLS/UDP socket or
 * `fetch` targeting a non-loopback host, and fails the test process on exit even if application
 * code caught and swallowed the error.
 *
 * Loopback addresses (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/8`, `localhost`) and Unix domain
 * sockets remain allowed so offline local HTTP/socket tests work without network access.
 */
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";

export interface OfflineNetworkViolation {
  kind: "tcp" | "tls" | "udp" | "fetch";
  target: string;
}

export class OfflineNetworkGuardError extends Error {
  readonly code = "OFFLINE_NETWORK_GUARD";
  readonly kind: OfflineNetworkViolation["kind"];
  readonly target: string;

  constructor(kind: OfflineNetworkViolation["kind"], target: string) {
    super(`Offline test guard refused non-loopback ${kind} connection to ${target}`);
    this.name = "OfflineNetworkGuardError";
    this.kind = kind;
    this.target = target;
  }
}

function isValidIpv4Octets(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

/** Returns true iff `host` is omitted (defaults to loopback) or explicitly names a loopback address. */
export function isLoopbackHost(host: string | undefined | null): boolean {
  if (host === undefined || host === null || host === "") return true;
  const normalized = String(host).trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "" || normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (normalized.startsWith("127.") && isValidIpv4Octets(normalized)) {
    return true;
  }
  if (normalized.startsWith("::ffff:127.") && isValidIpv4Octets(normalized.slice(7))) {
    return true;
  }
  return false;
}

let installed = false;
const processViolations: OfflineNetworkViolation[] = [];
let capturedViolations: OfflineNetworkViolation[] | null = null;

function recordViolation(kind: OfflineNetworkViolation["kind"], target: string): OfflineNetworkGuardError {
  const violation: OfflineNetworkViolation = { kind, target };
  if (capturedViolations !== null) {
    capturedViolations.push(violation);
  } else {
    processViolations.push(violation);
  }
  return new OfflineNetworkGuardError(kind, target);
}

function extractSocketTarget(args: readonly unknown[]): { isUnix: boolean; host?: string; port?: string | number } {
  const first = args[0];
  if (Array.isArray(first)) {
    // Node's internal normalized connect form: [options, cb]
    return extractSocketTarget(first);
  }
  if (typeof first === "object" && first !== null) {
    const opts = first as { path?: unknown; host?: unknown; port?: unknown };
    if (typeof opts.path === "string" && opts.path.length > 0) {
      return { isUnix: true };
    }
    return {
      isUnix: false,
      ...(typeof opts.host === "string" ? { host: opts.host } : {}),
      ...(typeof opts.port === "number" || typeof opts.port === "string" ? { port: opts.port } : {}),
    };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) {
    return { isUnix: true };
  }
  const second = args[1];
  return {
    isUnix: false,
    ...(typeof second === "string" ? { host: second } : {}),
    ...(typeof first === "number" || typeof first === "string" ? { port: first } : {}),
  };
}

/** Installs the non-loopback network guard once per process. Idempotent. */
export function installOfflineNetworkGuard(): void {
  if (installed) return;
  installed = true;

  const origNetConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedNetConnect(
    this: net.Socket,
    ...args: Parameters<typeof origNetConnect>
  ): net.Socket {
    const target = extractSocketTarget(args);
    if (!target.isUnix && !isLoopbackHost(target.host)) {
      const label = target.port !== undefined ? `${target.host}:${target.port}` : String(target.host);
      throw recordViolation("tcp", label);
    }
    return origNetConnect.apply(this, args);
  } as typeof origNetConnect;

  const origTlsConnect = tls.connect;
  tls.connect = function guardedTlsConnect(this: unknown, ...args: Parameters<typeof origTlsConnect>): tls.TLSSocket {
    const target = extractSocketTarget(args);
    if (!target.isUnix && !isLoopbackHost(target.host)) {
      const label = target.port !== undefined ? `${target.host}:${target.port}` : String(target.host);
      throw recordViolation("tls", label);
    }
    return Reflect.apply(origTlsConnect, this, args) as tls.TLSSocket;
  } as typeof origTlsConnect;

  const origDgramConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function guardedDgramConnect(
    this: dgram.Socket,
    ...args: Parameters<typeof origDgramConnect>
  ): void {
    const port = args[0];
    const host = typeof args[1] === "string" ? args[1] : undefined;
    if (!isLoopbackHost(host)) {
      throw recordViolation("udp", `${host}:${String(port)}`);
    }
    return origDgramConnect.apply(this, args);
  } as typeof origDgramConnect;

  const origDgramSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function guardedDgramSend(
    this: dgram.Socket,
    ...args: readonly unknown[]
  ): void {
    // Overloads: send(msg, [offset, length,] [port,] [address,] [callback])
    let host: string | undefined;
    let port: number | undefined;
    if (typeof args[1] === "number" && typeof args[2] === "number") {
      if (typeof args[3] === "number") port = args[3];
      if (typeof args[4] === "string") host = args[4];
    } else if (typeof args[1] === "number") {
      port = args[1];
      if (typeof args[2] === "string") host = args[2];
    }
    if (host !== undefined && !isLoopbackHost(host)) {
      throw recordViolation("udp", port !== undefined ? `${host}:${port}` : host);
    }
    return Reflect.apply(origDgramSend, this, args) as void;
  } as typeof origDgramSend;

  const origFetch = globalThis.fetch;
  if (typeof origFetch === "function") {
    globalThis.fetch = function guardedFetch(
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ): ReturnType<typeof fetch> {
      const rawUrl = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      let parsed: URL | null = null;
      try {
        parsed = new URL(rawUrl);
      } catch {
        parsed = null;
      }
      if (
        parsed !== null
        && (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "ws:" || parsed.protocol === "wss:")
        && !isLoopbackHost(parsed.hostname)
      ) {
        const err = recordViolation("fetch", `${parsed.origin}${parsed.pathname}`);
        return Promise.reject(err);
      }
      return origFetch.call(this, input, init);
    };
  }

  process.on("beforeExit", () => {
    if (processViolations.length === 0) return;
    const summary = processViolations.map((v) => `${v.kind}:${v.target}`).join(", ");
    process.stderr.write(
      `FAIL offline-network-guard: ${processViolations.length} non-loopback network attempt(s) detected in ${process.argv[1] ?? "test"}: ${summary}\n`,
    );
    process.exitCode = 1;
  });
}

/** Installs the guard automatically when running inside `node --test` unless opted out. */
export function maybeInstallOfflineNetworkGuard(): void {
  if (process.env.NODE_TEST_CONTEXT !== undefined && process.env.OPENSQUADRON_ALLOW_LIVE_NETWORK !== "1") {
    installOfflineNetworkGuard();
  }
}

/**
 * Runs `fn` while capturing violations into a local list rather than failing the process on exit.
 * Intended strictly for unit-testing the offline guard itself.
 */
export async function captureOfflineNetworkViolations<T>(
  fn: () => Promise<T> | T,
): Promise<{ result: T; violations: OfflineNetworkViolation[] }> {
  installOfflineNetworkGuard();
  const prev = capturedViolations;
  const local: OfflineNetworkViolation[] = [];
  capturedViolations = local;
  try {
    const result = await fn();
    return { result, violations: local };
  } finally {
    capturedViolations = prev;
  }
}

maybeInstallOfflineNetworkGuard();
