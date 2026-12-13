import type { McpScope } from "@opensquadron/contracts/agentic";

const escape = (text: string) => text.replace(/[&<>"']/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!);

export function loginPage(uid: string, csrf: string, client: string, scopes: McpScope[], clientId?: string): string {
  const permissions = [
    scopes.includes("read") && "<li><strong>Read</strong> lets the app view the treasury, positions, proposals and policy. It can prepare drafts for your review.</li>",
    scopes.includes("write") && "<li><strong>Propose (write)</strong> requires an active agent that can only propose. A host that supports agent submission can send an eligible draft to that agent after you confirm it.</li>",
  ].filter(Boolean).join("");
  const id = clientId ? escape(clientId.slice(0, 5)) + "…" + escape(clientId.slice(-5)) : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to OpenSquadron</title></head>
<body><main data-uid="${escape(uid)}" data-csrf="${escape(csrf)}"><h1>Connect to OpenSquadron</h1>
<p><strong><bdi>${escape(client)}</bdi></strong>${id ? ` (ID <code>${id}</code>)` : ""} requests access to one squadron.</p>
<ul>${permissions}</ul>
<p>Built-in drafts open in OpenSquadron for wallet review. Signing in creates no proposal. Only members can approve and execute.</p>
<p>Check the app, wallet and squadron in the sign-in message before signing.</p>
<p><label>Wallet <select id="wallet" aria-label="Wallet"></select></label></p>
<p><label>Squadron address <input id="multisig" autocomplete="off" autocapitalize="none" spellcheck="false" required></label></p>
<button id="connect" type="button">Connect wallet and sign in</button><p id="status" role="status" aria-live="polite"></p>
<p>To end access, sign in to <strong>AI apps</strong> in OpenSquadron and hold <strong>Remove</strong> for this app. This disconnects it from every squadron for this wallet.</p>
</main><script type="module" src="/oauth/assets/login.js"></script></body></html>`;
}
