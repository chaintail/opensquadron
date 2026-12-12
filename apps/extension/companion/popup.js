"use strict";
const node = (id) => document.getElementById(id);
const approve = node("approve");
const deny = node("deny");
const screens = {
  none: ["No vault selected", "Open Apps in your squadron, choose a vault and launch a site. Then open this companion in the new tab."],
  changed: ["The site changed", "The connection was cancelled. Check the web address and start again from Apps."],
  unavailable: ["Couldn’t connect", "Reopen the site from Apps. Check that this extension can run in the tab you chose."],
  permission: ["Connect this vault?", "This site can see the vault’s public address and request a proposal. You review each request in OpenSquadron. Nothing signs or executes here."],
  connected: ["Vault connected", "Choose OpenSquadron in the site’s wallet list. Requests open for review in your squadron."],
  review: ["Request open", "Switch to OpenSquadron to review or decline. Disconnecting closes the request."],
  closed: ["Disconnected", "Start a new connection from Apps whenever you’re ready."],
};
let view = null;
function render(reply) {
  const state = reply?.state ?? "unavailable";
  const [title, note] = screens[state] ?? screens.unavailable;
  node("title").textContent = title;
  node("note").textContent = note;
  node("details").hidden = !reply?.address;
  if (reply?.address) {
    node("site").textContent = reply.origin;
    node("vault").textContent = "Vault " + reply.index;
    node("address").textContent = reply.address;
  }
  node("visit").hidden = state !== "none";
  approve.hidden = state !== "permission";
  deny.hidden = !["permission", "connected", "review"].includes(state);
  deny.textContent = state === "permission" ? "Cancel" : "Disconnect";
  approve.disabled = false;
  deny.disabled = false;
  view = reply;
}
async function request(kind) {
  approve.disabled = true;
  deny.disabled = true;
  try {
    const reply = await chrome.runtime.sendMessage({ kind, tabId: view?.tabId, origin: view?.origin, address: view?.address });
    render(reply?.state === "connected" && view?.address ? { ...view, ...reply } : reply);
  } catch { render(null); }
}
approve.addEventListener("click", () => void request("allow"));
deny.addEventListener("click", () => void request("close"));
void request("inspect");
