import { APP_PORT, SITE_PORT, LIFETIME_MS, reviewer, grant, siteDocument, unsigned, outcome } from "./policy.mjs";

// All state is tied to open ports. Losing either document, the worker or the grant closes it.
const sessions = new Set();
function post(port, message) {
  try { port.postMessage(message); return true; } catch { return false; }
}
function close(s, reason = "closed") {
  if (!sessions.delete(s)) return;
  clearTimeout(s.timer);
  s.onConnected?.(false);
  s.onConnected = null;
  for (const port of [s.site, s.app]) {
    if (!port) continue;
    post(port, { kind: "closed", reason });
    try { port.disconnect(); } catch {}
  }
}
function live(s) {
  if (!s || !sessions.has(s)) return false;
  if (Date.now() >= s.expires) { close(s, "expired"); return false; }
  return true;
}
function state(s, stage) {
  s.stage = stage;
  if (!post(s.app, { kind: "state", stage, origin: s.grant.origin, address: s.grant.address, expires: s.expires })) close(s);
}
function bySite(id) { return [...sessions].find((s) => s.siteId === id); }

chrome.runtime.onMessageExternal.addListener((message, sender, respond) => {
  if (message?.kind === "probe" && reviewer(sender)) respond({ protocol: 1 });
});

chrome.runtime.onConnectExternal.addListener((app) => {
  const sender = app.sender;
  if (app.name !== APP_PORT || !reviewer(sender)) { app.disconnect(); return; }
  const appId = sender.tab.id;
  for (const candidate of sessions) if (candidate.appId === appId) close(candidate, "replaced");
  const s = { app, appId, siteId: null, site: null, stage: "new", pending: null, expires: Date.now() + LIFETIME_MS };
  sessions.add(s);
  s.timer = setTimeout(() => close(s, "expired"), LIFETIME_MS);
  app.onDisconnect.addListener(() => close(s));
  app.onMessage.addListener((message) => {
    if (!live(s)) return;
    if (message?.kind === "keep") return;
    if (message?.kind === "close") { close(s); return; }
    if (message?.kind === "open" && s.stage === "new") {
      s.grant = grant(message);
      if (!s.grant) { close(s, "invalid"); return; }
      s.stage = "opening";
      chrome.tabs.create({ url: s.grant.origin + "/", active: true }).then(({ id }) => {
        if (!live(s)) return;
        if (!Number.isInteger(id)) { close(s, "unavailable"); return; }
        s.siteId = id;
        state(s, "permission");
      }).catch(() => close(s, "unavailable"));
      return;
    }
    if (message?.kind === "return" && s.siteId !== null) {
      chrome.tabs.update(s.siteId, { active: true }).catch(() => close(s));
      return;
    }
    if (message?.kind !== "result" || !s.site || !s.pending || message.id !== s.pending) return;
    const value = outcome(message);
    const reply = value
      ? { kind: "response", id: s.pending, result: value }
      : { kind: "response", id: s.pending, error: "Request declined in OpenSquadron." };
    s.pending = null;
    if (!post(s.site, reply)) { close(s); return; }
    if (value) close(s, "reviewed");
    else state(s, "connected");
  });
});

chrome.runtime.onConnect.addListener((site) => {
  const s = bySite(site.sender?.tab?.id);
  if (site.name !== SITE_PORT || !live(s) || !siteDocument(site.sender, s, chrome.runtime.id) ||
      s.stage !== "granting" || s.site || site.sender.documentId !== s.documentId) {
    site.disconnect();
    return;
  }
  s.site = site;
  site.onDisconnect.addListener(() => close(s, "navigated"));
  site.onMessage.addListener((m) => {
    if (!live(s)) return;
    if (m?.kind === "disconnect") { close(s); return; }
    if (s.stage !== "connected" || s.pending || m?.kind !== "propose" || typeof m.id !== "string" ||
        !/^[a-f0-9-]{36}$/.test(m.id) || m.address !== s.grant.address || m.chain !== "solana:mainnet" ||
        !unsigned(m.transaction)) {
      post(site, { kind: "response", id: m?.id, error: "One unsigned vault transaction is required." });
      return;
    }
    // The site cannot supply or refresh this timestamp. A queued message
    // must still belong to this exact, unexpired document grant.
    const receivedAt = Date.now();
    s.pending = m.id;
    state(s, "review");
    if (!post(s.app, { kind: "request", id: m.id, origin: s.grant.origin, address: s.grant.address,
        transaction: m.transaction, receivedAt, expires: s.expires })) {
      close(s);
      return;
    }
    chrome.tabs.update(s.appId, { active: true }).catch(() => close(s));
  });
  state(s, "connected");
  post(site, { kind: "connected", address: s.grant.address, publicKey: s.grant.key });
  s.onConnected?.(true);
  s.onConnected = null;
});

async function popup(message) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const s = bySite(tab?.id);
  if (!live(s)) return { state: "none" };
  let url;
  try { url = new URL(tab.url); } catch { return { state: "unavailable" }; }
  if (url.origin !== s.grant.origin || url.username || url.password || tab.pendingUrl) {
    close(s, "navigated"); return { state: "changed" };
  }
  if (message.kind === "close") { close(s); return { state: "closed" }; }
  if (message.kind === "allow") {
    if (message.origin !== s.grant.origin || message.address !== s.grant.address || message.tabId !== s.siteId ||
        s.stage !== "permission") return { state: "changed" };
    s.stage = "granting";
    try {
      // Pin the exact top-level document again immediately before enabling the wallet.
      const [doc] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => location.origin });
      if (!live(s) || !doc?.documentId || doc.frameId !== 0 || doc.result !== s.grant.origin) throw new Error();
      s.documentId = doc.documentId;
      const target = { tabId: tab.id, documentIds: [s.documentId] };
      const attached = new Promise((resolve) => {
        const timer = setTimeout(() => { s.onConnected = null; resolve(false); }, 2000);
        s.onConnected = (ok) => { clearTimeout(timer); resolve(ok); };
      });
      await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["bridge.js"] });
      if (!live(s) || !(await attached) || !live(s) || !s.site) throw new Error();
      await chrome.scripting.executeScript({ target, world: "MAIN", files: ["wallet.js"] });
      if (!live(s) || !s.site) throw new Error();
      return { state: "connected" };
    } catch { close(s, "unavailable"); return { state: "unavailable" }; }
  }
  return { state: s.stage, origin: s.grant.origin, address: s.grant.address, index: s.grant.index, tabId: s.siteId };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return;
  popup(message).then(respond, () => respond({ state: "unavailable" }));
  return true;
});

chrome.tabs.onRemoved.addListener((id) => {
  for (const s of sessions) if (s.appId === id || s.siteId === id) close(s, "navigated");
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status !== "loading") return;
  const s = bySite(id);
  if (s && s.stage !== "permission") close(s, "navigated");
});
