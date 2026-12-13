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

/** A successful probe belongs to this Apps document in the current profile.
 * It is neither permission from a site nor proof of a reviewed package. */
async function available(api: Runtime | undefined): Promise<boolean> {
  try {
    return !!api?.sendMessage && (await api.sendMessage(COMPANION_ID, { kind: "probe" }))?.protocol === 1;
  } catch { return false; }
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
  const expiry = useRef<number | null>(null);
  const busy = useRef(false);
  const pending = useRef<Pending | null>(null);

  useEffect(() => {
    let active = true;
    void available(runtime()).then((ready) => { if (active) setInstalled(ready); });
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
    if (expiry.current !== null) window.clearTimeout(expiry.current);
    expiry.current = null;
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
      const api = runtime();
      const ready = await available(api);
      if (epoch !== generation.current) return;
      if (!api || !ready) {
        setInstalled(false);
        close("The companion is unavailable in this Chrome profile. Check the extension and refresh Apps.");
        return;
      }
      await verifySigningNetwork(settings);
      if (epoch !== generation.current) return;
      if (api !== runtime() || document.visibilityState !== "visible") {
        close("Return to Apps and choose a site again.");
        return;
      }
      const start = Date.now();
      let expires: number | undefined;
      let stage: Stage = "opening";
      let awaitingRequest = false;
      const port = api.connect(COMPANION_ID, { name: NAME });
      channel.current = port;
      const expire = () => {
        if (channel.current === port) close("This connection expired. Review the site to reconnect.");
      };
      expiry.current = window.setTimeout(expire, LIFETIME);
      port.onDisconnect.addListener(() => {
        void api.lastError;
        if (channel.current === port) {
          setInstalled(false);
          close("The companion disconnected. Check this Chrome profile and refresh Apps to reconnect.");
        }
      });
      port.onMessage.addListener((message) => {
        if (channel.current !== port) return;
        if (!message || message.kind === "closed") {
          close(message?.reason === "expired" ? "This connection expired. Review the site to reconnect."
            : message?.reason === "navigated" ? "The website changed. Review the exact domain again before sharing."
            : ended);
          return;
        }
        if (message.origin !== site.origin || message.address !== vault.address) {
          close("The site or vault changed. Start a new connection.");
          return;
        }
        if (message.kind === "state" && !pending.current &&
            (message.stage === "permission" || message.stage === "connected" || message.stage === "review")) {
          if (awaitingRequest || !nextStage(stage, message.stage)) {
            close("The site connection changed unexpectedly. Review the site again.");
            return;
          }
          if (typeof message.expires !== "number" || !Number.isSafeInteger(message.expires) ||
              message.expires <= Date.now() || (expires !== undefined && message.expires !== expires)) {
            close(ended);
            return;
          }
          if (expires === undefined) {
            if (expiry.current !== null) window.clearTimeout(expiry.current);
            expiry.current = window.setTimeout(expire, Math.max(0, Math.min(start + LIFETIME, message.expires) - Date.now()));
          }
          expires = message.expires;
          stage = message.stage;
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
      if (channel.current !== port) return;
      // Only keep this temporary review channel alive while its review document exists.
      lease.current = window.setInterval(() => {
        if (channel.current !== port) return;
        if (Date.now() < start || Date.now() >= Math.min(start + LIFETIME, expires ?? Infinity)) { close(ended); return; }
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

/** A review can only follow toolbar consent. Declining a request restores
 * the existing connection after the worker acknowledges the decline. */
export function nextStage(previous: Stage, next: Stage) {
  return previous === "opening" ? next === "permission"
    : previous === "connected" ? next === "review"
    : next === "connected";
}
