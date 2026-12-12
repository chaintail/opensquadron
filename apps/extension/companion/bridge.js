// Isolated world. Only this script has access to the one document-bound extension port.
(() => {
  "use strict";
  if (top !== self || location.protocol !== "https:") return;
  const origin = location.origin;
  const port = chrome.runtime.connect({ name: "opensquadron.site.v1" });
  let grant = null;
  let closed = false;
  let pending = null;
  const send = (value) => window.postMessage({ ...value, channel: "opensquadron.from-companion.v1" }, origin);
  function forget() {
    if (closed) return;
    closed = true;
    grant = null;
    window.removeEventListener("message", receive);
    send({ kind: "closed" });
    port.disconnect();
  }
  function receive(event) {
    if (closed || event.source !== window || event.origin !== origin || event.data?.channel !== "opensquadron.to-companion.v1") return;
    const m = event.data;
    if (m.kind === "disconnect") { forget(); return; }
    if (typeof m.id !== "string" || m.id.length !== 36) return;
    if (m.kind === "connect") {
      if (grant) send({ kind: "response", id: m.id, result: grant });
      else if (!pending) pending = { id: m.id, waiting: true };
      return;
    }
    if (m.kind !== "propose" || !grant || pending || m.address !== grant.address || m.chain !== "solana:mainnet" ||
        typeof m.transaction !== "string" || m.transaction.length > 1644) {
      send({ kind: "response", id: m.id, error: "Connect first and finish any request in progress." });
      return;
    }
    pending = { id: m.id };
    port.postMessage({ kind: "propose", id: m.id, address: grant.address, chain: m.chain, transaction: m.transaction });
  }
  port.onMessage.addListener((message) => {
    if (message.kind === "closed") { forget(); return; }
    if (message.kind === "connected") {
      grant = { address: message.address, publicKey: message.publicKey };
      if (pending?.waiting) {
        send({ kind: "response", id: pending.id, result: grant });
        pending = null;
      }
    } else if (message.kind === "response" && pending?.id === message.id) {
      pending = null;
      send(message);
    }
  });
  port.onDisconnect.addListener(() => { void chrome.runtime.lastError; forget(); });
  window.addEventListener("message", receive);
  window.addEventListener("pagehide", forget, { once: true });
})();
