import type { McpScope } from "@opensquadron/contracts/agentic";

const escape = (text: string) => text.replace(/[&<>"']/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!);

export function loginPage(uid: string, csrf: string, client: string, scopes: McpScope[]): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to OpenSquadron</title></head>
<body><main data-uid="${escape(uid)}" data-csrf="${escape(csrf)}"><h1>Connect to OpenSquadron</h1>
<p>${escape(client)} requests ${escape(scopes.join(" and "))} permission.</p>
<p>Read permission shows your treasury and prepares drafts. Write permission lets your squadron's agent propose a draft you confirm. Members still approve and execute.</p>
<label>Wallet <select id="wallet" aria-label="Wallet"></select></label>
<label>Squadron address <input id="multisig" autocomplete="off" spellcheck="false" required></label>
<button id="connect" type="button">Connect wallet and sign in</button><p id="status" role="status" aria-live="polite"></p>
</main><script type="module" src="/oauth/assets/login.js"></script></body></html>`;
}
