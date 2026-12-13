import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const here = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const hash = value => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'";

function show(model) {
  const el = id => document.getElementById(id);
  const local = () => location.protocol === 'file:' && !location.host && !location.hash && !location.search && window.top === window;
  function check() {
    if (!local()) {
      el('rehearsal').hidden = true;
      el('blocked').hidden = false;
      return false;
    }
    return true;
  }
  if (!check()) return;
  window.addEventListener('hashchange', check);
  window.addEventListener('popstate', check);
  const number = n => n.toLocaleString('en-US');
  const actions = {
    approve_legacy: ['Approve a proposal', 'One member vote on a vault proposal.'],
    long: ['Execute · 24 destinations', 'A stress test outside the four-payment editor.'],
    four: ['Four USDC payments', 'Propose four transfers with four new token accounts and a 64-byte memo.'],
    sol: ['Two SOL payments', 'Propose two transfers to wallet addresses with a short memo.'],
    spl: ['Two USDC payments', 'Propose two transfers with one new token account and a short memo.'],
    execute_v0_0_tables: ['Execute · no lookup table', 'A compact vault execution with all accounts listed directly.'],
    execute_v0_1_tables: ['Execute · 1 lookup table', 'A vault execution using one address lookup table.'],
    execute_v0_2_tables: ['Execute · 2 lookup tables', 'A vault execution using two address lookup tables.'],
    execute_v0_0_tables_ephemeral: ['Execute · extra signer', 'A vault execution using a temporary program signer.'],
  };
  for (const [id, [name]] of Object.entries(actions)) el('action').add(new Option(name, id));
  model.sessions.forEach((chars, i) => el('session').add(new Option(
    ['Short', 'Modeled', 'Long'][i] + ' · ' + chars + ' characters', String(chars))));
  el('session').selectedIndex = 1;

  function render() {
    if (!check()) return;
    const id = el('action').value;
    const provider = document.querySelector('input[name=wallet]:checked').value;
    const chars = Number(el('session').value);
    const packet = model.packets.find(item => item.id === id);
    const row = model.rows.find(item => item.id === id && item.provider === provider && item.chars === chars);
    const delta = model.limit - row.upper;
    const over = delta < 0;
    const near = !over && delta < 32;
    const text = (key, value) => { el(key).textContent = value; };
    el('result').className = over || near ? 'warning' : '';
    text('status', over ? 'Over the app limit' : near ? 'Very little room' : 'Fits this example');
    text('estimate', number(row.upper));
    text('difference', number(Math.abs(delta)) + (over ? ' characters over' : ' characters left'));
    el('link').max = model.limit;
    el('link').value = Math.min(row.upper, model.limit);
    el('link').setAttribute('aria-valuetext', number(row.upper) + ' of ' + number(model.limit) + ' characters');
    text('description', actions[id][1]);
    text('wire', number(packet.wireBytes) + ' bytes');
    text('format', packet.version === 'legacy' ? 'Legacy' : 'Version 0');
    text('payload', number(row.payload));
    text('route', number(row.route));
    text('keys', number(row.keys));
    text('digest', packet.sha256);
    text('next', over ? 'Continue on the web' : near ? 'Keep a web option ready' : 'Check again on the phone');
    text('advice', over ? (['four', 'sol', 'spl'].includes(id)
      ? 'Check for an earlier submission first. If there is none, rebuild one proposal in the trusted web app. Compare the vault, recipients, token accounts, rent, fees and total before you approve anything.'
      : 'Open the existing proposal in the trusted web app. Confirm the same network, vault and proposal number. Review every instruction again before authorizing it.')
      : near
        ? 'A longer wallet session can put this request over the limit. If the phone stops, check for an earlier submission before recreating a draft on the web.'
        : 'Actual wallet sessions vary. Only a separate test on a physical iPhone can confirm the handoff and return.');
  }
  document.querySelectorAll('input,select').forEach(control => control.addEventListener('change', render));
  render();
  el('blocked').hidden = true;
  el('rehearsal').hidden = false;
}

export function page(model) {
  const css = here('./page.css');
  const script = '(' + show.toString() + ')(' + JSON.stringify(model).replaceAll('<', '\\u003c') + ');';
  const mark = here('../../../packages/ui-tokens/brand/mark.svg').replace('#15171D', 'currentColor');
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; "
    + 'script-src ' + hash(script) + '; style-src ' + hash(css);
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>iPhone wallet check · OpenSquadron</title>
<style>${css}</style>
</head><body>
<header><span class="brand"><span aria-hidden="true">${mark}</span>OpenSquadron</span>
<span class="badge">Offline</span></header>
<main>
<h1>iPhone wallet check</h1>
<p class="intro">See how large a wallet link gets after encryption. These examples never open a wallet or send a transaction.</p>
<p id="blocked">Open the original file directly on this device with JavaScript enabled. Web hosts, embedded views and links with added parameters are blocked.</p>
<div id="rehearsal" hidden>
<div class="panel">
<section aria-label="Choose an example">
<fieldset><legend>Wallet</legend>
<div class="segmented">
<label><input name="wallet" type="radio" value="phantom" checked><span>Phantom</span></label>
<label><input name="wallet" type="radio" value="solflare"><span>Solflare</span></label>
</div></fieldset>
<label for="action">Transaction</label><select id="action"></select>
<p id="description"></p>
<label for="session">Session length</label><select id="session"></select>
</section>
<section id="result" aria-live="polite" aria-atomic="true" aria-label="Estimated link size">
<h2 id="status"></h2>
<div class="reading"><strong id="estimate"></strong> of 2,048 characters</div>
<progress id="link" aria-label="Wallet link length"></progress>
<p id="difference"></p>
<dl class="facts"><div><dt>Unsigned transaction</dt><dd id="wire"></dd></div>
<div><dt>Message format</dt><dd id="format"></dd></div></dl>
</section>
</div>
<aside><h2 id="next"></h2><p id="advice"></p></aside>
<details>
<summary>How the estimate works</summary>
<p>The iPhone app limits each wallet link to 2,048 characters. The transaction travels inside an encrypted request, so a small enough transaction can still exceed the link limit.</p>
<dl class="facts"><div><dt>Address and return path</dt><dd id="route"></dd></div>
<div><dt>Public key and nonce</dt><dd id="keys"></dd></div>
<div><dt>Encrypted request</dt><dd id="payload"></dd></div></dl>
<p>The estimate adds the maximum encoded character counts for this example. The offline check also measures encrypted requests with synthetic sessions. Actual session lengths and wallet behavior can differ.</p>
<p>Unsigned example SHA-256</p><code id="digest"></code>
</details>
</div></main>
<script>${script}</script>
</body></html>\n`;
}
