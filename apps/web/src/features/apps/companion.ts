import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Site, Vault } from "./sites.ts";
import { verifySigningNetwork } from "../../app/cluster.ts";
import type { Settings } from "../../app/settings.ts";

export const COMPANION_ID = "bchnjafljcaeaampbhabfhmgknfhflmp";
const NAME = "opensquadron.apps.v1";
type Stage = "opening" | "permission" | "connected" | "review";
interface Request { id: string; transaction: string }
interface Pending extends Request {
  receivedAt: number;
  isCurrent: () => boolean;
}
const LIFETIME = 15 * 60 * 1000;

// Only the worker stamps a request. Reject an old queued event, a clock
// rollback, a restarted worker or a different grant on the same channel.
export function freshEvent(receivedAt: unknown, expires: unknown, openedAt: number, pinnedExpiry: number, now: number) {
  return typeof receivedAt === "number" && Number.isSafeInteger(receivedAt) &&
    typeof expires === "number" && Number.isSafeInteger(expires) && expires === pinnedExpiry &&
    openedAt <= receivedAt && receivedAt <= now && now - receivedAt < 30_000 &&
    now < expires && now - openedAt < LIFETIME && expires - receivedAt <= LIFETIME;
}
export interface Session {
  site: Site;
  stage: Stage;
  request?: Pending;
}

interface Channel {
  postMessage(value: Record<string, unknown>): void;
  disconnect(): void;
  onMessage: { addListener(callback: (value: Record<string, unknown>) => void): void };
  onDisconnect: { addListener(callback: () => void): void };
}
interface Runtime {
  sendMessage(id: string, value: { kind: "probe" }): Promise<{ protocol: number } | undefined>;
  connect(id: string, settings: { name: string }): Channel;
  lastError?: unknown;
}

function runtime(): Runtime | undefined {
  if (window.top !== window || window.location.origin !== "https://app.opensquadron.com") return;
  return (window as Window & { chrome?: { runtime?: Runtime } }).chrome?.runtime;
}
const ended = "The connection ended. Check your proposals before starting another request.";
function stop(port: Channel | null) {
  try { port?.postMessage({ kind: "close" }); } catch { /* Already disconnected. */ }
  try { port?.disconnect(); } catch { /* Already disconnected. */ }
}

export function requestOf(message: Record<string, unknown>, origin: string, address: string): Request | null {
  const { id, transaction } = message;
  if (message.kind !== "request" || message.origin !== origin || message.address !== address ||
      typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
      typeof transaction !== "string" || transaction.length < 180 || transaction.length > 1644) return null;
  try {
    const bytes = atob(transaction);
    if (bytes.length < 134 || bytes.length > 1232 || btoa(bytes) !== transaction || bytes.charCodeAt(0) !== 1 ||
        bytes.slice(1, 65) !== "\0".repeat(64) ||
        !(bytes.charCodeAt(65) === 1 || (bytes.charCodeAt(65) === 128 && bytes.charCodeAt(66) === 1))) return null;
    return { id, transaction };
  } catch { return null; }
}

/** No session or transaction bytes in persistent storage, URLs, history, or the clipboard. */
export function useCompanion(settings: Settings, vault: Vault, eligible: boolean) {
  const [installed, setInstalled] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState("");
  const channel = useRef<Channel | null>(null);
  const generation = useRef(0);
  const lease = useRef<number | null>(null);
  const busy = useRef(false);
  const pending = useRef<Pending | null>(null);

  useEffect(() => {
    const api = runtime();
    if (!api?.sendMessage) return;
    let active = true;
    try {
      void api.sendMessage(COMPANION_ID, { kind: "probe" })
        .then((reply) => { if (active && reply?.protocol === 1) setInstalled(true); })
        .catch(() => { /* Standalone browser mode. */ });
    } catch { /* Runtime unavailable. */ }
    return () => { active = false; };
  }, []);

  function clear() {
    generation.current++;
    const port = channel.current;
    channel.current = null;
    pending.current = null;
    busy.current = false;
    if (lease.current !== null) window.clearInterval(lease.current);
    lease.current = null;
    stop(port);
  }
  function close(message = "Disconnected from the site.") {
    clear();
    setSession(null);
    setNotice(message);
  }
  useLayoutEffect(() => {
    function pageHidden() { if (busy.current) close(ended); }
    window.addEventListener("pagehide", pageHidden);
    return () => {
      window.removeEventListener("pagehide", pageHidden);
      clear();
    };
  }, []);

  async function open(site: Site) {
    if (!installed || !eligible || busy.current || settings.network !== "mainnet-beta") return;
    busy.current = true;
    const epoch = ++generation.current;
    setNotice("");
    setSession({ site, stage: "opening" });
    try {
      await verifySigningNetwork(settings);
      if (epoch !== generation.current) return;
      const api = runtime();
      if (!api || document.visibilityState !== "visible") {
        close("Return to Apps and choose a site again.");
        return;
      }
      const start = Date.now();
      let expires: number | undefined;
      let awaitingRequest = false;
      const port = api.connect(COMPANION_ID, { name: NAME });
      channel.current = port;
      port.onDisconnect.addListener(() => {
        void api.lastError;
        if (channel.current === port) close(ended);
      });
      port.onMessage.addListener((message) => {
        if (channel.current !== port) return;
        if (!message || message.kind === "closed") {
          close(message?.reason === "expired" ? "This connection expired. Choose the site to reconnect." : ended);
          return;
        }
        if (message.origin !== site.origin || message.address !== vault.address) {
          close("The site or vault changed. Start a new connection.");
          return;
        }
        if (message.kind === "state" && !pending.current &&
            (message.stage === "permission" || message.stage === "connected" || message.stage === "review")) {
          if (typeof message.expires !== "number" || !Number.isSafeInteger(message.expires) ||
              message.expires <= Date.now() || (expires !== undefined && message.expires !== expires)) {
            close(ended);
            return;
          }
          expires = message.expires;
          awaitingRequest = message.stage === "review";
          setSession({ site, stage: message.stage });
          return;
        }
        const request = requestOf(message, site.origin, vault.address);
        if (!awaitingRequest || !request || pending.current) { close("The site sent an unexpected request. Connection closed."); return; }
        awaitingRequest = false;
        const { receivedAt } = message;
        if (!expires || typeof receivedAt !== "number" || !freshEvent(receivedAt, message.expires, start, expires, Date.now())) {
          close("This request expired or couldn’t be dated. Reconnect with the latest companion.");
          return;
        }
        const deadline = Math.min(start + LIFETIME, expires);
        const active: Pending = {
          ...request, receivedAt,
          isCurrent: () => {
            const now = Date.now();
            return pending.current === active && channel.current === port && generation.current === epoch &&
              busy.current && now >= receivedAt && now < deadline;
          },
        };
        pending.current = active;
        setSession({ site, stage: "review", request: active });
      });
      port.postMessage({ kind: "open", origin: site.origin, index: vault.index, address: vault.address });
      // Only keep this temporary review channel alive while its review document exists.
      lease.current = window.setInterval(() => {
        if (channel.current !== port) return;
        if (Date.now() < start || Date.now() - start >= LIFETIME) { close(ended); return; }
        try { port.postMessage({ kind: "keep" }); } catch { close(ended); }
      }, 20_000);
    } catch {
      if (epoch === generation.current) close("Couldn’t verify this connection. Check both mainnet providers and the desktop companion.");
    }
  }

  function returnToSite() {
    try { channel.current?.postMessage({ kind: "return" }); } catch { close(ended); }
  }
  function answer(request: Pending, value: { status: "submitted" | "pending"; index: string } | null) {
    const port = channel.current;
    if (!port || pending.current !== request) return false;
    if (!request.isCurrent()) { close(ended); return false; }
    pending.current = null;
    try {
      port.postMessage({ kind: "result", id: request.id, ...(value ?? { status: "declined" }) });
      if (!value && session) setSession({ site: session.site, stage: "connected" });
      return true;
    } catch { close(ended); return false; }
  }
  return { installed, session, notice, open, close, answer, returnToSite };
}
