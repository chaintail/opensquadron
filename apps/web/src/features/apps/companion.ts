import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Site, Vault } from "./sites.ts";
import { verifySigningNetwork } from "../../app/cluster.ts";
import type { Settings } from "../../app/settings.ts";

export const COMPANION_ID = "bchnjafljcaeaampbhabfhmgknfhflmp";
const NAME = "opensquadron.apps.v1";
type Stage = "opening" | "permission" | "connected" | "review";
interface Request { id: string; transaction: string }
export interface Session {
  site: Site;
  stage: Stage;
  request?: Request;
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
  const pending = useRef<string | null>(null);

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
          setSession({ site, stage: message.stage });
          return;
        }
        const request = requestOf(message, site.origin, vault.address);
        if (!request || pending.current) { close("The site sent an unexpected request. Connection closed."); return; }
        pending.current = request.id;
        setSession({ site, stage: "review", request });
      });
      port.postMessage({ kind: "open", origin: site.origin, index: vault.index, address: vault.address });
      // Only keep this temporary review channel alive while its review document exists.
      const start = Date.now();
      lease.current = window.setInterval(() => {
        if (channel.current !== port) return;
        if (Date.now() - start >= 15 * 60 * 1000) { close(ended); return; }
        try { port.postMessage({ kind: "keep" }); } catch { close(ended); }
      }, 20_000);
    } catch {
      if (epoch === generation.current) close("Couldn’t verify this connection. Check both mainnet providers and the desktop companion.");
    }
  }

  function returnToSite() {
    try { channel.current?.postMessage({ kind: "return" }); } catch { close(ended); }
  }
  function answer(id: string, value: { status: "submitted" | "pending"; index: string } | null) {
    const port = channel.current;
    if (!port || pending.current !== id) return;
    pending.current = null;
    try {
      port.postMessage({ kind: "result", id, ...(value ?? { status: "declined" }) });
      if (!value && session) setSession({ site: session.site, stage: "connected" });
    } catch { close(ended); }
  }
  return { installed, session, notice, open, close, answer, returnToSite };
}
