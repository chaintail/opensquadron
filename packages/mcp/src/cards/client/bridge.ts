/** Small MCP Apps adapter for hosts that do not inject window.openai. The
 * handshake goes only to this frame's parent. Pin its origin before accepting
 * data. Only complete tool results replace the card a person is reviewing. */
import type { Host } from "./app.ts";

export function connectFrame(update: () => void): Host | undefined {
  if (window.parent === window) return;
  const view: Host = {};
  const peer = window.parent;
  const protocolVersion = "2026-01-26";
  let origin: string | undefined;
  let ready = false;
  let sequence = 0;
  let closed = false;
  const pending = new Map<number, (value: unknown, error: boolean) => void>();
  const post = (fields: object) => {
    if (!closed) peer.postMessage({ jsonrpc: "2.0", ...fields }, !origin || origin === "null" ? "*" : origin);
  };
  const call = (method: string, params: object): Promise<unknown> => new Promise((resolve, reject) => {
    if (closed) { reject(new Error("Card closed")); return; }
    const id = ++sequence;
    const timeout = window.setTimeout(() => pending.get(id)?.(null, true), 20_000);
    pending.set(id, (value, failed) => {
      pending.delete(id);
      clearTimeout(timeout);
      if (failed) reject(new Error("The host could not complete the action."));
      else resolve(value);
    });
    post({ method, params, id });
  });
  const context = (value: unknown) => {
    if (value && typeof value === "object" && "theme" in value && (value.theme === "light" || value.theme === "dark")) view.theme = value.theme;
  };
  const receive = (e: MessageEvent) => {
    if (e.source !== peer || closed || (origin !== undefined && e.origin !== origin)) return;
    const data = e.data as Record<string, unknown> | null;
    if (!data || data.jsonrpc !== "2.0") return;
    if (!data.method && typeof data.id === "number") {
      const resolve = pending.get(data.id);
      if (!resolve) return;
      origin ??= e.origin;
      resolve(data.result, !!data.error);
      return;
    }
    if (!ready) return;
    const params = data.params as Record<string, unknown> | undefined;
    switch (data.method) {
      case "ui/notifications/tool-result":
        view.toolOutput = params?.isError ? null : params?.structuredContent;
        view.toolResponseMetadata = params?._meta as Record<string, unknown> | undefined ?? null;
        break;
      case "ui/notifications/host-context-changed":
        context(params);
        break;
      case "ui/notifications/tool-input":
      case "ui/notifications/tool-cancelled":
        view.toolOutput = view.toolResponseMetadata = null;
        break;
      case "ui/resource-teardown":
        post({ result: {}, id: data.id });
        closed = true;
        window.removeEventListener("message", receive);
        for (const done of pending.values()) done(null, true);
        view.toolOutput = view.toolResponseMetadata = null;
        break;
      default: return;
    }
    update();
  };
  window.addEventListener("message", receive);
  void call("ui/initialize", {
    protocolVersion, appInfo: { name: "OpenSquadron", version: "1.0.0" }, appCapabilities: { availableDisplayModes: ["inline"] },
  }).then(result => {
    const init = result as { protocolVersion?: string; hostCapabilities?: Record<string, unknown>; hostContext?: unknown };
    if (init?.protocolVersion !== protocolVersion || !init.hostCapabilities) return;
    context(init.hostContext);
    if (init.hostCapabilities.serverTools) view.callTool = (name, args) => call("tools/call", { name, arguments: args });
    if (init.hostCapabilities.openLinks) view.openExternal = ({ href }) => { void call("ui/open-link", { url: href }).catch(() => {}); };
    view.sendFollowUpMessage = ({ prompt }) => {
      void call("ui/message", { role: "user", content: [{ type: "text", text: prompt }] }).catch(() => {});
    };
    view.notifyIntrinsicHeight = height => post({ method: "ui/notifications/size-changed", params: { height } });
    ready = true;
    post({ method: "ui/notifications/initialized", params: {} });
    update();
  }).catch(() => { window.removeEventListener("message", receive); });
  return view;
}
