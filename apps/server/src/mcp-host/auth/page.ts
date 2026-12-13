import { createHash } from "node:crypto";
import type { McpScope } from "@opensquadron/contracts/agentic";

const escape = (text: string) => text.replace(/[&<>"']/g, value => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[value]!);

// The OAuth host serves this page independently of the web bundle and its fonts.
// Pin the static stylesheet in the CSP and never interpolate request data into it.
const styles = `
:root {
  color-scheme: light dark;
  --paper: #f4f1e8;
  --card: #fdfcf8;
  --ink: #15171d;
  --sub: #464c58;
  --line: #868b83;
  --brand: #164b35;
  --wash: #e1ebdf;
  --on-brand: #fff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #0a0c12;
    --card: #181c26;
    --ink: #ece9e0;
    --sub: #b5bac6;
    --line: #747e91;
    --brand: #5ccb95;
    --wash: #1b312f;
    --on-brand: #0a0c12;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font: 1rem/1.45 system-ui, sans-serif;
  overflow-wrap: anywhere;
}
main {
  max-width: 34rem;
  margin: auto;
  padding: clamp(1rem, 4vw, 2rem);
  display: grid;
  gap: 1.25rem;
}
section { min-width: 0; }
h1 { font-size: clamp(1.6rem, 4vw, 2.25rem); line-height: 1.12; letter-spacing: -.04em; margin: 0 0 .9rem; }
p, ul { margin: 0; }
p + p, li + li { margin-top: .5rem; }
ul { list-style: none; padding: 0; margin: 1rem 0 .6rem; }
li strong { color: var(--brand); }
.client { font-weight: 650; }
.meta, .hint, #status { color: var(--sub); font-size: .9rem; }
.meta { margin-top: .3rem; }
code { white-space: nowrap; }
.fields {
  padding: clamp(1rem, 4vw, 1.75rem);
  background: var(--card);
  border-radius: 1.5rem;
  box-shadow: 0 1px 3px #14231c14;
}
label { display: block; font-weight: 600; font-size: .95rem; margin-bottom: .4rem; }
button, select, textarea {
  min-height: 3rem;
  border-radius: .8rem;
  font: inherit;
  color: var(--ink);
  padding: .62rem .8rem;
  width: 100%;
  background: var(--card);
  border: 1px solid var(--line);
}
select, textarea { display: block; margin-bottom: .9rem; }
textarea { resize: vertical; font-family: ui-monospace, monospace; }
button { cursor: pointer; border: 0; font-weight: 650; color: var(--brand); background: var(--wash); }
#connect { color: var(--on-brand); background: var(--brand); }
.actions { display: grid; gap: .6rem; margin-top: 1rem; }
:focus-visible { outline: 3px solid var(--brand); outline-offset: 3px; }
:disabled { opacity: .68; cursor: default; }
#status:not(:empty) { margin-top: .9rem; color: var(--brand); font-weight: 550; }
@media (min-width: 54rem) {
  main {
    max-width: 61rem;
    min-height: 100svh;
    align-content: center;
    align-items: center;
    grid-template-columns: 1fr 1.1fr;
    gap: clamp(2rem, 5vw, 4rem);
  }
  .actions { grid-template-columns: minmax(0, 1fr) auto; }
}
`;
export const styleSource = `'sha256-${createHash("sha256").update(styles).digest("base64")}'`;

export function loginPage(uid: string, csrf: string, client: string, scopes: McpScope[], clientId?: string, destination?: string): string {
  const permissions = [
    scopes.includes("read") && "<li><strong>Read</strong> lets the app view the treasury, positions, proposals and policy. It can prepare drafts for your review.</li>",
    scopes.includes("write") && "<li><strong>Propose (write)</strong> requires an active agent that can only propose. A host that supports agent submission can send an eligible draft to that agent after you confirm it.</li>",
  ].filter(Boolean).join("");
  const id = clientId ? escape(clientId.slice(0, 5)) + "…" + escape(clientId.slice(-5)) : "";
  const title = scopes.includes("write") ? "Allow proposal access?" : "Allow read access?";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to OpenSquadron</title><style>${styles}</style></head>
<body><main data-uid="${escape(uid)}" data-csrf="${escape(csrf)}">
<section aria-labelledby="consent">
<h1 id="consent">${title}</h1>
<p><bdi class="client">${escape(client)}</bdi> requests access to one squadron in OpenSquadron.</p>
<p class="meta">${destination ? `Return to <bdi>${escape(destination)}</bdi>` : ""}${id ? ` · ID <code>${id}</code>` : ""}</p>
<ul>${permissions}</ul>
<p class="hint">Built-in drafts open in OpenSquadron for wallet review. Signing in creates no proposal. Only members can approve and execute.</p>
<p class="hint">To end access, sign in to <strong>AI apps</strong> and hold <strong>Remove</strong> for this app. This disconnects it from every squadron for this wallet.</p>
</section>
<section class="fields" aria-label="Member sign-in">
<label for="wallet">Wallet</label>
<select id="wallet"></select>
<label for="multisig">Squadron address</label>
<textarea id="multisig" rows="2" autocomplete="off" autocapitalize="none" spellcheck="false" required></textarea>
<p class="hint">Check the app, wallet and squadron in the sign-in message. Cancel if anything looks unfamiliar.</p>
<div class="actions">
<button id="connect" type="button">Connect wallet and sign in</button>
<button id="cancel" type="button">Cancel</button>
</div>
<p id="status" role="status" aria-live="polite" aria-atomic="true"></p>
<noscript>Enable JavaScript to connect, or close this page to leave without granting access.</noscript>
</section>
</main><script type="module" src="/oauth/assets/login.js"></script></body></html>`;
}
