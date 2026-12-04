// G-S0 probe: Jupiter swap aggregator, read-only, no key. Node 24, no deps.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../proof/gates/s0.json');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL = 'So11111111111111111111111111111111111111112';
const USER = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
const HOSTS = ['https://quote-api.jup.ag/v6', 'https://lite-api.jup.ag/swap/v1', 'https://api.jup.ag/swap/v1'];
const res = { read_at_utc: new Date().toISOString(), candidates: [], user_pubkey: USER, routes: {} };
async function req(url, init) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  } catch (e) { return { status: 0, text: String(e), headers: new Headers() }; }
}
const qs = (d) => `?inputMint=${USDC}&outputMint=${SOL}&amount=2000000&slippageBps=50${d ? '&onlyDirectRoutes=true' : ''}`;
let base;
for (const h of HOSTS) {
  const r = await req(h + '/quote' + qs(false));
  res.candidates.push({ base: h, quote_status: r.status, body: r.status === 200 ? undefined : r.text.slice(0, 300) });
  if (r.status === 200 && !base) {
    base = h;
    const g = (k) => r.headers.get(k);
    res.rate_limit = { observed_headers: { 'x-ratelimit-remaining': g('x-ratelimit-remaining'), 'x-ratelimit-current': g('x-ratelimit-current'), 'x-ratelimit-reset': g('x-ratelimit-reset') },
      note: 'limit = remaining + current (per window ending at reset epoch)', limit: Number(g('x-ratelimit-remaining')) + Number(g('x-ratelimit-current')) };
  }
}
if (!base) { res.refusal = 'no candidate answered 200'; } else {
  const u = new URL(base);
  res.host = u.host; res.quote_path = u.pathname + '/quote'; res.swap_instructions_path = u.pathname + '/swap-instructions';
  res.key_needed = false; res.key_note = 'requests sent without any x-api-key header returned 200';
  const ixs = (i) => [i.tokenLedgerInstruction, ...(i.computeBudgetInstructions || []), ...(i.setupInstructions || []), i.swapInstruction, i.cleanupInstruction, ...(i.otherInstructions || [])].filter(Boolean);
  for (const [name, direct] of [['direct', true], ['normal', false]]) {
    const o = {};
    const q = await req(base + '/quote' + qs(direct));
    o.quote_status = q.status;
    if (q.status !== 200) { o.refusal = q.text.slice(0, 500); res.routes[name] = o; continue; }
    o.out_amount = q.json.outAmount; o.route_hops = q.json.routePlan.length; o.route_labels = q.json.routePlan.map((p) => p.swapInfo.label);
    const s = await req(base + '/swap-instructions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quoteResponse: q.json, userPublicKey: USER }) });
    o.swap_instructions_status = s.status;
    if (s.status !== 200) { o.refusal = s.text.slice(0, 500); res.routes[name] = o; continue; }
    const j = s.json, all = ixs(j);
    o.counts = { compute_budget: (j.computeBudgetInstructions || []).length, setup: (j.setupInstructions || []).length, swap: j.swapInstruction ? 1 : 0, cleanup: j.cleanupInstruction ? 1 : 0, other: (j.otherInstructions || []).length + (j.tokenLedgerInstruction ? 1 : 0), total: all.length };
    const acc = new Set(); for (const i of all) { acc.add(i.programId); for (const a of i.accounts) acc.add(a.pubkey); }
    o.distinct_accounts = acc.size; o.address_lookup_tables = j.addressLookupTableAddresses || [];
    res.routes[name] = o;
  }
  const ok = Object.values(res.routes).filter((r) => r.swap_instructions_status === 200).length;
  res.off_curve_user_accepted = ok > 0 ? true : false;
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(res, null, 2) + '\n');
console.log(JSON.stringify(res, null, 1));
