"use strict";
// ---- exact
const MINUS = "−";
const NBSP = " ";
const EXACT = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
function parse(value ) {
if (typeof value !== "string" || !EXACT.test(value)) throw new TypeError(`Expected an exact decimal string, got ${String(value)}`);
const [whole = "0", fraction = ""] = value.split(".");
return { coefficient: BigInt(whole + fraction), scale: fraction.length };
}
function places(n ) {
if (!Number.isSafeInteger(n) || n < 0 || n > 18) throw new RangeError("Display places must be an integer from 0 to 18");
return n;
}
function toUnits(value , p , rounding ) {
if (!["towardZero", "awayFromZero", "floor", "ceil", "halfEven"].includes(rounding)) throw new TypeError("Expected a named rounding mode");
const { coefficient, scale } = parse(value);
if (scale <= p) return coefficient * 10n ** BigInt(p - scale);
const divisor = 10n ** BigInt(scale - p);
const quotient = coefficient / divisor;
const remainder = coefficient % divisor;
if (remainder === 0n) return quotient;
const negative = coefficient < 0n;
const direction = negative ? -1n : 1n;
const twice = (negative ? -remainder : remainder) * 2n;
const up =
rounding === "awayFromZero" ||
(rounding === "floor" && negative) ||
(rounding === "ceil" && !negative) ||
(rounding === "halfEven" && (twice > divisor || (twice === divisor && quotient % 2n !== 0n)));
return quotient + (up ? direction : 0n);
}
function compareExact(a , b ) {
const x = parse(a);
const y = parse(b);
const s = Math.max(x.scale, y.scale);
const l = x.coefficient * 10n ** BigInt(s - x.scale);
const r = y.coefficient * 10n ** BigInt(s - y.scale);
return l < r ? -1 : l > r ? 1 : 0;
}
function group(digits ) {
return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
function decimalParts(value , p , rounding ) {
const units = toUnits(value, places(p), rounding);
const negative = units < 0n;
const digits = (negative ? -units : units).toString().padStart(p + 1, "0");
const whole = digits.slice(0, digits.length - p) || "0";
const fraction = p === 0 ? "" : digits.slice(digits.length - p);
return { negative, zero: units === 0n, whole: group(whole), fraction };
}
function signOf(parts , sign ) {
if (parts.zero) return "";
if (parts.negative) return MINUS;
return sign === "always" ? "+" : "";
}
function joined(parts ) {
return parts.fraction ? `${parts.whole}.${parts.fraction}` : parts.whole;
}
function usd(value , rounding , sign = "negative") {
const parts = decimalParts(value, 2, rounding);
return `${signOf(parts, sign)}$${joined(parts)}`;
}
function usdParts(value , rounding , sign = "negative") {
const parts = decimalParts(value, 2, rounding);
return { sign: signOf(parts, sign), symbol: "$", whole: parts.whole, cents: `.${parts.fraction}` };
}
function tokenPlaces(symbol , decimals ) {
if (symbol === "SOL") return 4;
if (symbol === "USDC" || symbol === "USDT") return 2;
return Math.min(Math.max(0, decimals), 6);
}
function tokenAmount(value , symbol , decimals , rounding , sign = "negative") {
const parts = decimalParts(value, tokenPlaces(symbol, decimals), rounding);
return `${signOf(parts, sign)}${joined(parts)}${NBSP}${symbol}`;
}
function percent(value , p , rounding , sign = "negative") {
const parts = decimalParts(value, p, rounding);
return `${signOf(parts, sign)}${joined(parts)}%`;
}
function shareOf(part , total ) {
const a = parse(part);
const b = parse(total);
const s = Math.max(a.scale, b.scale);
const pa = a.coefficient * 10n ** BigInt(s - a.scale);
const pb = b.coefficient * 10n ** BigInt(s - b.scale);
if (pb <= 0n || pa <= 0n) return "0";
const hundredths = (pa * 10000n) / pb;
const capped = hundredths > 10000n ? 10000n : hundredths;
const whole = capped / 100n;
const frac = (capped % 100n).toString().padStart(2, "0").replace(/0+$/, "");
return frac ? `${whole}.${frac}` : whole.toString();
}
function sumExact(values ) {
let scale = 0;
for (const x of values) scale = Math.max(scale, parse(x).scale);
let total = 0n;
for (const x of values) {
const p = parse(x);
total += p.coefficient * 10n ** BigInt(scale - p.scale);
}
const negative = total < 0n;
const digits = (negative ? -total : total).toString().padStart(scale + 1, "0");
const whole = digits.slice(0, digits.length - scale);
const frac = scale ? digits.slice(digits.length - scale).replace(/0+$/, "") : "";
const out = frac ? `${whole}.${frac}` : whole;
return negative && out !== "0" ? `-${out}` : out;
}
function keepUnits(text ) {
return text.replace(/(\d)[ \t]+(?=(?:[A-Z][A-Za-z]{0,11}|s|min|h|d)\b)/g, `$1${NBSP}`);
}
function fromScaled(coefficient , scale ) {
const negative = coefficient < 0n;
const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, "0");
const whole = digits.slice(0, digits.length - scale);
const fraction = scale ? digits.slice(digits.length - scale).replace(/0+$/, "") : "";
const out = fraction ? `${whole}.${fraction}` : whole;
return negative && out !== "0" ? `-${out}` : out;
}
function div100(value ) {
const { coefficient, scale } = parse(value);
return fromScaled(coefficient, scale + 2);
}
function absExact(value ) {
const { coefficient, scale } = parse(value);
return fromScaled(coefficient < 0n ? -coefficient : coefficient, scale);
}
function isNegative(value ) {
return parse(value).coefficient < 0n;
}
function isExact(value ) {
return typeof value === "string" && EXACT.test(value);
}

// ---- time
function age(ms ) {
const s = Math.max(0, Math.floor(ms / 1000));
if (s < 60) return `${s}${NBSP}s`;
const m = Math.floor(s / 60);
if (m < 60) return `${m}${NBSP}min`;
const h = Math.floor(m / 60);
if (h < 48) return `${h}${NBSP}h`;
return `${Math.floor(h / 24)}${NBSP}d`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function wallParts(at , timeZone ) {
const f = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const parts = f.formatToParts(new Date(at));
const get = (type ) => Number(parts.find((p) => p.type === type)?.value ?? "0");
return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute") };
}
function clock(at , now , timeZone ) {
const a = wallParts(at, timeZone);
const n = wallParts(now, timeZone);
const hm = `${String(a.h).padStart(2, "0")}:${String(a.mi).padStart(2, "0")}`;
if (a.y === n.y && a.mo === n.mo && a.d === n.d) return hm;
const day = `${a.d}${NBSP}${MONTHS[a.mo - 1] ?? ""}`;
return a.y === n.y ? `${day}${NBSP}${hm}` : `${day}${NBSP}${a.y}${NBSP}${hm}`;
}
function countdown(ms ) {
const total = Math.max(0, Math.ceil(ms / 1000));
const h = Math.floor(total / 3600);
const m = Math.floor((total % 3600) / 60);
const s = total % 60;
const ss = String(s).padStart(2, "0");
return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
function shortKey(key ) {
return key.length <= 9 ? key : `${key.slice(0, 4)}…${key.slice(-4)}`;
}

// ---- vnode
function h(tag , attrs , ...children ) {
const clean = {};
for (const [k, v] of Object.entries(attrs ?? {})) if (v !== undefined) clean[k] = v;
const flat = [];
for (const c of children.flat()) if (c !== null && c !== false && c !== undefined) flat.push(c);
return { tag, attrs: clean, children: flat };
}
function findAll(node , test ) {
const out = test(node) ? [node] : [];
for (const c of node.children) if (typeof c !== "string") out.push(...findAll(c, test));
return out;
}
function byTestId(node , id ) {
return findAll(node, (n) => n.attrs["data-testid"] === id)[0];
}
function textOf(node ) {
if (typeof node === "string") return node;
return node.children.map(textOf).join("");
}
function cls(...names ) {
return names.filter(Boolean).join(" ");
}
function mountNode(doc , node ) {
if (typeof node === "string") return doc.createTextNode(node);
const svg = node.tag.startsWith("svg:");
const el = svg ? doc.createElementNS("http://www.w3.org/2000/svg", node.tag.slice(4)) : doc.createElement(node.tag);
for (const [k, v] of Object.entries(node.attrs)) el.setAttribute(k, v);
for (const c of node.children) el.appendChild(mountNode(doc, c));
return el;
}

// ---- glyphs
const SET = {
check: { name: "Passed", box: "0 0 24 24", parts: [{ d: "M5 12.5 10 17.2 19 7", width: 3 }] },
bang: { name: "Review", box: "0 0 24 24", parts: [{ d: "M12 5.5v8.5M12 18.2v.3", width: 3.2 }] },
x: { name: "Stop", box: "0 0 24 24", parts: [{ d: "M6.5 6.5l11 11M17.5 6.5l-11 11", width: 3 }] },
right: { name: "to", box: "0 0 24 24", parts: [{ d: "M9 5l7 7-7 7", width: 1.8 }] },
up: { name: "above", box: "0 0 24 24", parts: [{ d: "M12 19V5.5M6 11.5l6-6 6 6", width: 2.4 }] },
down: { name: "below", box: "0 0 24 24", parts: [{ d: "M12 5v13.5M6 12.5l6 6 6-6", width: 2.4 }] },
out: { name: "Opens in a new tab", box: "0 0 24 24", parts: [{ d: "M13.5 4.5h6v6M19.5 4.5 11 13M17.5 13.5v4.4a1.6 1.6 0 0 1-1.6 1.6H6.1a1.6 1.6 0 0 1-1.6-1.6V8.1a1.6 1.6 0 0 1 1.6-1.6h4.4", width: 1.6 }] },
dartO: { name: "Agent", box: "0 0 16 16", parts: [{ d: "M8 1.8 13.6 14 8 10.9 2.4 14Z", width: 1.5 }] },
};
function glyph(id , named = false) {
const g = SET[id] ;
return h(
"svg:svg",
{ class: `glyph glyph-${id}`, viewBox: g.box, focusable: "false", ...(named ? { role: "img", "aria-label": g.name } : { "aria-hidden": "true" }) },
...g.parts.map((p) =>
p.fill
? h("svg:path", { d: p.d, fill: "currentColor" })
: h("svg:path", { d: p.d, fill: "none", stroke: "currentColor", "stroke-width": String(p.width ?? 1.6), "stroke-linecap": "round", "stroke-linejoin": "round" }),
),
);
}
function verdictGlyph(v , named = false) {
return glyph(v === "pass" ? "check" : v === "review" ? "bang" : "x", named);
}

// ---- words
const VENUE_NAMES = { jupiter: "Jupiter", percolator: "Percolator", phoenix: "Phoenix" };
const CONFIG_TITLES = {
addMember: "Add a member",
removeMember: "Remove a member",
changeThreshold: "Change how many approvals are needed",
setTimeLock: "Change the wait before a proposal can run",
setRentCollector: "Change who receives returned rent",
addSpendingLimit: "Add a spending limit",
removeSpendingLimit: "Remove a spending limit",
};
const MAX_DATA_CHARS = 64;
const short = (address ) => (address.length > 12 ? `${address.slice(0, 4)}...${address.slice(-4)}` : address);
const symbolOf = (asset ) => asset.symbol ?? (asset.mint === "SOL" ? "SOL" : short(asset.mint));
const amountOf = (value , asset ) => `${value} ${symbolOf(asset)}`;
const settleNote = (settle ) =>
settle === "keeper" ? "Fills a moment after you run it, not in the same step." : "Fills in the same step.";
function fieldsOf(action ) {
switch (action.kind) {
case "transfer":
return {
amount: action.amount,
symbol: symbolOf(action.asset),
from: action.from,
to: action.to,
toShort: short(action.to),
};
case "swap":
return {
sellAmount: action.sellAmount,
sellSymbol: symbolOf(action.sell),
buySymbol: symbolOf(action.buy),
minBuyAmount: action.minBuyAmount,
route: action.route,
};
case "perp.open":
case "perp.close": {
const base = action.market.split("-")[0] ?? action.market;
const size = action.sizeUsd !== undefined ? `${action.sizeUsd} USD` : action.sizeBase !== undefined ? `${action.sizeBase} ${base}` : undefined;
return {
side: action.side,
market: action.market,
venue: VENUE_NAMES[action.venue],
size,
collateral: action.collateral ? amountOf(action.collateral.amount, action.collateral.asset) : undefined,
limitPrice: action.limitPrice,
settleNote: settleNote(action.settle),
account: action.account,
};
}
case "perp.collateral": {
const deposit = action.direction === "deposit";
const symbol = symbolOf(action.asset);
return {
move: deposit ? `Add ${action.amount} ${symbol} to` : `Take ${action.amount} ${symbol} out of`,
venue: VENUE_NAMES[action.venue],
amount: action.amount,
symbol,
moveNote: deposit ? "The money leaves the vault and backs your positions." : "The money returns to the vault.",
account: action.account,
};
}
case "perp.account":
return {
opTitle: action.op === "create" ? "Open" : "Close",
venue: VENUE_NAMES[action.venue],
opNote: action.op === "create" ? "A trading account the vault needs before it can trade." : "Make sure the account holds no money first.",
account: action.account,
};
case "config":
return { opTitle: CONFIG_TITLES[action.op], before: action.before, after: action.after };
case "token.authority": {
const titles = { approve: "Let another account spend tokens", setAuthority: "Give control of a token account away", closeAccount: "Close a token account" };
const notes = {
approve: "That account can move these tokens without a vote.",
setAuthority: "The new controller can move everything in it.",
closeAccount: "The account is closed and its balance is sent on.",
};
const roles = { approve: "Spender", setAuthority: "New controller", closeAccount: "Balance goes to" };
return {
opTitle: titles[action.op],
opNote: notes[action.op],
account: action.account,
toRole: action.to === undefined ? undefined : roles[action.op],
to: action.to,
};
}
case "system.takeover":
return {
opTitle: action.op === "assign" ? "Hand an account to another program" : "Change how much data an account holds",
opNote:
action.op === "assign"
? "After this the other program controls the account."
: "The account is resized by the system program.",
account: action.account,
to: action.to,
};
case "account.create":
case "token.account.create":
case "compute.budget":
case "memo":
return { detail: action.detail };
case "unknown":
return {
programId: action.programId,
accountCount: String(action.accounts.length),
dataHex: action.dataHex.length > MAX_DATA_CHARS ? `${action.dataHex.slice(0, MAX_DATA_CHARS)}...` : action.dataHex,
};
}
}
const FIELD = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
function fill(template , vars ) {
let missing = false;
const text = template.replace(FIELD, (_m, name ) => {
const value = vars[name];
if (value === undefined) missing = true;
return value ?? "";
});
return missing ? undefined : text;
}
function renderWording(key , vars , table ) {
const entry = table[key];
const title = fill(entry.title, vars);
if (title === undefined) throw new Error(`wording title for ${key} names a field with no value`);
const lines = [];
for (const template of entry.lines) {
const line = fill(template, vars);
if (line !== undefined) lines.push(line);
}
return { key, title, lines };
}
function describeAction(action , table ) {
return renderWording(action.kind, fieldsOf(action), table);
}
const KEY = /(?<!Data )\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
function shortenKeys(text ) {
return text.replace(KEY, (k) => shortKey(k)).replace(/([A-Za-z0-9]{4})\.\.\.([A-Za-z0-9]{4})/g, "$1…$2");
}

// ---- rules
const RULE_DEFS = {
runway: { name: "Runway", onChain: false, unit: "months", bound: "min" },
singleAsset: { name: "Single asset", onChain: false, unit: "pct", bound: "max", subjectInCurrent: true },
executionDiscount: { name: "Price tolerance", onChain: false, unit: "bps", bound: "max" },
providerSpread: { name: "Price sources apart", onChain: false, unit: "bps", bound: "max" },
poolImpact: { name: "Pool impact", onChain: false, unit: "bps", bound: "max", subjectInCurrent: true },
hedgeBand: { name: "Hedge band", onChain: false, unit: "pct", bound: "band", subjectInCurrent: true },
leverage: { name: "Leverage", onChain: false, unit: "x", bound: "max" },
allowedPrograms: { name: "Allowed programs", onChain: false, unit: "count", bound: "max" },
agentDailyProposals: { name: "Proposals per day", onChain: false, unit: "count", bound: "max" },
threshold: { name: "Threshold", onChain: true, unit: "count", bound: "min" },
timeLock: { name: "Time lock", onChain: true, unit: "sec", bound: "min" },
agentPermission: { name: "Agent permission", onChain: true, unit: "mask", bound: "equal" },
spendingLimit: { name: "Spending limit", onChain: true, unit: "raw", bound: "max", subjectInCurrent: true },
};
function trimmed(value , rounding ) {
const p = decimalParts(value, 1, rounding);
const whole = p.whole;
return p.fraction === "0" || p.fraction === "" ? whole : `${whole}.${p.fraction}`;
}
function toPercentBps(bps , rounding ) {
const p = decimalParts(div100(bps), 2, rounding);
return `${p.whole}.${p.fraction}%`;
}
function permission(mask ) {
const n = Number(mask);
if (!Number.isInteger(n) || n < 0) return mask;
if ((n & 4) !== 0) return "Can execute";
if ((n & 2) !== 0) return "Can vote";
if ((n & 1) !== 0) return "Propose only";
return "No access";
}
function direction(bound , current , limit ) {
if (bound === "min") return "floor";
if (bound === "max") return "ceil";
return compareExact(current, limit) < 0 ? "floor" : "ceil";
}
function ruleView(e , band ) {
const at = e.rule.indexOf(":");
const id = at < 0 ? e.rule : e.rule.slice(0, at);
const subject = at < 0 ? undefined : e.rule.slice(at + 1);
const def = RULE_DEFS[id];
const breach = e.state === "breach";
if (!def) return { rule: e.rule, id, subject, name: id, current: e.current, limit: e.limit, breach, onChain: e.onChain };
const rounding = direction(def.bound, e.current, e.limit);
const sub = def.subjectInCurrent && subject !== undefined ? `${id === "spendingLimit" ? shortKey(subject) : subject} ` : "";
let current ;
let limit ;
switch (def.unit) {
case "months":
{
const m = decimalParts(e.current, 1, rounding);
current = `${m.whole}.${m.fraction}${NBSP}months`;
}
limit = `${def.bound} ${trimmed(e.limit, "halfEven")}${NBSP}months`;
break;
case "pct":
current = id === "hedgeBand" ? `${sub}${trimmed(e.current, rounding)}%${NBSP}hedged` : `${sub}${trimmed(e.current, rounding)}%`;
if (def.bound === "band") {
const useBand = band && subject !== undefined && band.symbol === subject;
limit = useBand ? `${band.min}% to ${band.max}%` : compareExact(e.current, e.limit) < 0 ? `min ${trimmed(e.limit, "halfEven")}%` : `max ${trimmed(e.limit, "halfEven")}%`;
} else limit = `${def.bound} ${trimmed(e.limit, "halfEven")}%`;
break;
case "bps":
current = `${sub}${toPercentBps(e.current, rounding)}`;
limit = `${def.bound} ${toPercentBps(e.limit, "halfEven")}`;
break;
case "x": {
const c = decimalParts(e.current, 2, rounding);
const l = decimalParts(e.limit, 2, "halfEven");
current = `${c.whole}.${c.fraction}x`;
limit = `${def.bound} ${l.whole}.${l.fraction}x`;
break;
}
case "sec":
current = `${e.current}${NBSP}s`;
limit = `${def.bound} ${e.limit}${NBSP}s`;
break;
case "mask":
current = permission(e.current);
limit = permission(e.limit);
break;
case "count":
current = id === "agentDailyProposals" ? `${e.current}${NBSP}today` : e.current;
limit = `${def.bound} ${e.limit}`;
break;
default:
current = `${sub}${e.current}`;
limit = `${def.bound} ${e.limit}`;
}
return { rule: e.rule, id, subject, name: def.name, current, limit, breach, onChain: def.onChain || e.onChain };
}
function pillText(v ) {
return `${v.name} ${v.current}`;
}
function breachCount(n ) {
return `${n} ${n === 1 ? "breach" : "breaches"}`;
}

// ---- checks
const RANK = { pass: 0, review: 1, stop: 2 };
function worstFirst (findings ) {
return findings.map((f, i) => ({ f, i })).sort((a, b) => RANK[b.f.verdict] - RANK[a.f.verdict] || a.i - b.i).map((x) => x.f);
}
function gapPct(value ) {
if (!isExact(value)) return undefined;
const v = absExact(value);
const p = decimalParts(v, compareExact(v, "1") >= 0 ? 1 : 2, "awayFromZero");
const fraction = p.fraction.replace(/0+$/, "");
return `${p.whole}${fraction ? `.${fraction}` : ""}%`;
}
function bpsPct(value ) {
if (value === undefined || !isExact(value)) return undefined;
const p = decimalParts(div100(value), 2, "awayFromZero");
return `${p.whole}.${p.fraction}%`;
}
function shareWords(value ) {
if (value === undefined || !isExact(value)) return undefined;
const p = decimalParts(value, 0, "halfEven");
return `${p.whole}%`;
}
function oldestAge(raw ) {
if (raw === undefined) return undefined;
try {
const ages = JSON.parse(raw) ;
if (!Array.isArray(ages) || ages.length === 0) return undefined;
const worst = Math.max(...ages.filter((a) => typeof a === "number"));
return Number.isFinite(worst) ? age(worst) : undefined;
} catch {
return undefined;
}
}
function checkRow(f ) {
const i = f.inputs;
const row = (title , number ) => ({ check: f.check, verdict: f.verdict, title, ...(number === undefined ? {} : { number }) });
switch (f.check) {
case "market.swapMinimum": {
const under = i.underReferencePct;
const gap = under === undefined ? undefined : gapPct(under);
if (gap === undefined) return row("Minimum received");
if (under !== undefined && compareExact(absExact(under), "0") === 0) return row("Minimum received", "At market");
return row("Minimum received", `${gap} ${under !== undefined && isNegative(under) ? "above" : "under"} market`);
}
case "market.perpLimit": {
const gap = i.adversePct === undefined ? undefined : gapPct(i.adversePct);
return row("Limit price", gap === undefined ? undefined : `${gap} from market`);
}
case "market.poolDepth": {
const share = i.tradeSharePct === undefined ? undefined : gapPct(i.tradeSharePct);
return row("Pool depth", share === undefined ? undefined : `Trade ${share} of pool`);
}
case "market.providerSpread": {
const gap = bpsPct(i.widestBps);
return row("Price sources", gap === undefined ? undefined : `${gap} apart`);
}
case "recipient.novelty":
return row("Recipient", f.verdict === "pass" ? "Paid before" : "New recipient");
case "program.unknown":
return row("Programs", f.verdict === "pass" ? "All known" : "Unknown program");
case "authority.change":
return row("Control", f.verdict === "stop" ? "Authority change" : f.verdict === "review" ? "Settings change" : "No change");
case "treasury.share": {
const share = shareWords(i.sharePct);
return row("Share of treasury", share === undefined ? undefined : `${share} of NAV`);
}
case "payment.duplicate":
return row("Repeat payment", f.verdict === "pass" ? "No repeat" : "Repeat");
case "data.stale": {
if (f.verdict === "pass") {
const max = i.maxAgeMs !== undefined && /^[0-9]+$/.test(i.maxAgeMs) ? Math.floor(Number(i.maxAgeMs) / 1000) : undefined;
return row("Data age", max === undefined ? undefined : `All under${NBSP}${max}${NBSP}s`);
}
const worst = oldestAge(i.agesMs);
return row("Data age", worst === undefined ? undefined : `${worst} old`);
}
case "simulation.verdict": {
if (f.verdict === "pass") return row("Simulation", i.requiredScope === "execute" ? "Execute check passed" : "Simulated as vault");
return row("Simulation", f.verdict === "stop" && /contradict/i.test(f.title) ? "Contradicted" : "Not simulated");
}
case "agent.configProposal":
return row("Agent settings change", f.verdict === "pass" ? "No" : "Agent wants a settings change");
case "endpoint.mismatch":
return row("Endpoints", f.verdict === "pass" ? "Match" : "Disagree");
default:
return row(f.title);
}
}
function decidingFinding(findings ) {
const first = worstFirst(findings)[0];
return first && first.verdict !== "pass" ? first : undefined;
}
function verdictNumber(findings ) {
const d = decidingFinding(findings);
if (d) {
const r = checkRow(d);
return r.number ?? r.title;
}
const market = findings.find((f) => f.check.startsWith("market."));
const shown = market ? checkRow(market).number : undefined;
if (shown !== undefined) return shown;
const passed = findings.filter((f) => f.verdict === "pass").length;
return `${passed} of ${findings.length} passed`;
}

// ---- hold
function holdProgress(elapsed , duration ) {
if (duration <= 0) return 1;
return Math.min(1, Math.max(0, elapsed / duration));
}
function parseDuration(css , fallback ) {
const t = css.trim();
const ms = /^([0-9.]+)ms$/.exec(t);
if (ms?.[1]) return Number(ms[1]);
const s = /^([0-9.]+)s$/.exec(t);
if (s?.[1]) return Number(s[1]) * 1000;
return fallback;
}

// ---- views
const DRAFT_IDLE = { ack: false, phase: "idle", hold: 0 };
const LINES_SHOWN = 6;
const ALLOCATION_SHOWN = 5;
const FINDINGS_SHOWN = 3;
const EXPOSURE_SHOWN = 4;
const PATTERNS = ["solid", "hatch", "cross", "dots", "lines", "open"];
const COINGECKO_ATTRIBUTION = { text: "Powered by Coingecko API", url: "https://www.coingecko.com/en/api/" };
function safeHref(raw ) {
if (!raw) return undefined;
try {
const u = new URL(raw);
if (u.username || u.password) return undefined;
if (u.protocol === "https:") return u.href;
if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return u.href;
} catch {
return undefined;
}
return undefined;
}
function link(testid , label , href , attrs = {}) {
const safe = safeHref(href);
return h("a", { class: "act type-button-small", "data-testid": testid, "data-action": "open", ...(safe ? { href: safe, target: "_blank", rel: "noopener noreferrer", "data-href": safe } : { "aria-disabled": "true" }), ...attrs }, h("span", null, label), glyph("out", true));
}
function followUp(testid , label , prompt ) {
return h("button", { type: "button", class: "act type-button-small", "data-testid": testid, "data-action": "followup", "data-prompt": prompt }, h("span", null, label));
}
function attribution(a , testid ) {
if (!a) return null;
const safe = safeHref(a.url);
return h("a", { class: "attr type-caption", "data-testid": testid, ...(safe ? { href: safe, target: "_blank", rel: "noopener noreferrer", "data-href": safe } : {}) }, h("span", null, a.text), glyph("out", true));
}
function mark(env ) {
return h("svg:svg", { class: "mark", viewBox: "0 0 64 64", "aria-hidden": "true", focusable: "false" }, ...env.paths.mark.map((d) => h("svg:path", { d, fill: "currentColor" })));
}
function oldest(...times ) {
const known = times.filter((t) => typeof t === "number");
return Math.min(...known);
}
function head(env , squad , observedAt , oldestAt ) {
return h(
"div",
{ class: "head" },
mark(env),
h("span", { class: "brand type-label" }, "OpenSquadron"),
h("span", { class: "squad type-caption", "data-testid": "head-squad" }, squad),
h("span", { class: "when type-mono-small", "data-testid": "head-time" }, h("span", null, clock(observedAt, env.now, env.timeZone)), h("span", { class: "when-age" }, age(env.now - oldestAt))),
);
}
function squadName(name , multisig ) {
return name && name.length > 0 ? name : shortKey(multisig);
}
function foot(...items ) {
const kept = items.filter(Boolean);
return kept.length === 0 ? null : h("div", { class: "foot" }, ...kept);
}
function chip(verdict ) {
const word = verdict === "pass" ? "Pass" : verdict === "review" ? "Review" : "Stop";
return h("span", { class: `chip chip-${verdict} type-tag`, "data-verdict": verdict }, verdictGlyph(verdict), h("span", null, word));
}
function checkRowView(f , testid ) {
const r = checkRow(f);
return h(
"li",
{ class: `check check-${r.verdict}`, "data-testid": testid, "data-verdict": r.verdict },
h("span", { class: "check-mark" }, verdictGlyph(r.verdict)),
h("span", { class: "check-title type-label" }, r.title),
r.number === undefined ? null : h("span", { class: "check-num type-body" }, keepUnits(r.number)),
);
}
function section(label , ...children ) {
return h("section", { class: "block" }, label === null ? null : h("h2", { class: "placard type-placard" }, label), ...children);
}
function actionLines(actions , wording ) {
const out = [];
for (const a of actions) for (const line of describeAction(a, wording).lines) out.push(shortenKeys(line));
return out;
}
const SIDE_ACTIONS = new Set(["compute.budget", "memo", "account.create", "token.account.create"]);
function actionTitle(actions , wording ) {
const main = actions.find((a) => !SIDE_ACTIONS.has(a.kind)) ?? actions[0];
return main ? shortenKeys(describeAction(main, wording).title) : "";
}
function linesBlock(lines , testid ) {
const shown = lines.slice(0, LINES_SHOWN);
const more = lines.length - shown.length;
return h(
"ul",
{ class: "lines", "data-testid": testid },
...shown.map((l) => h("li", { class: "line type-body" }, l)),
more > 0 ? h("li", { class: "line line-more type-caption" }, `+${more} more`) : null,
);
}
const FLAG_TITLES = {
VAULT_TAKEOVER: "Vault ownership changes",
AUTHORITY_CHANGE: "Account authority changes",
TOKEN_DELEGATE_OR_CLOSE: "Token delegate or close",
AGENT_CONFIG_PROPOSAL: "Agent proposes a settings change",
ORPHANED_SPENDING_LIMIT: "Spending limit left without members",
PRICE_TOLERANCE_EXCEEDED: "Price outside tolerance",
PROVIDER_SPREAD_HIGH: "Price sources disagree",
DATA_STALE: "Price data is old",
UNKNOWN_PROGRAM: "Unknown program",
NEW_RECIPIENT: "New recipient",
DUPLICATE_PAYMENT: "Same payment as before",
TREASURY_SHARE_HIGH: "Large share of the treasury",
SIMULATION_FAILED: "Simulation failed",
SIMULATION_CONTRADICTED: "Simulation contradicts the proposal",
ENDPOINT_MISMATCH: "Endpoints disagree",
STALES_PENDING_PROPOSALS: "Makes open proposals stale",
POLICY_BREACH: "Breaks a policy rule",
TOKEN_SECURITY: "Token security warning",
PRICE_BAND_PASSED: "Price limit passed",
NONCE_USE: "Uses a durable nonce",
HEALTH: "Squadron health",
};
function flagsBlock(flags ) {
if (flags.length === 0) return null;
return h(
"ul",
{ class: "flags", "data-testid": "c2-flags" },
...flags.map((f) =>
h("li", { class: `flag flag-${f.severity === "danger" ? "stop" : "review"}`, "data-testid": `c2-flag-${f.code}` }, verdictGlyph(f.severity === "danger" ? "stop" : "review"), h("span", { class: "type-label" }, FLAG_TITLES[f.code] ?? f.code)),
),
);
}
function findingsBlock(findings , testid , rowId ) {
const bad = worstFirst(findings).filter((f) => f.verdict !== "pass").slice(0, FINDINGS_SHOWN);
return bad.length === 0
? h("div", { class: "allpass", "data-testid": testid }, verdictGlyph("pass"), h("span", { class: "type-label" }, "All checks pass"))
: h("ul", { class: "checks", "data-testid": testid }, ...bad.map((f) => checkRowView(f, rowId(f))));
}
function allocationRows(lines ) {
const sorted = lines.map((l, i) => ({ l, i })).sort((a, b) => -compareExact(a.l.valueUsd, b.l.valueUsd) || a.i - b.i).map((x) => x.l);
const top = sorted.slice(0, ALLOCATION_SHOWN).map((l) => ({ asset: l.asset, valueUsd: l.valueUsd, sharePct: l.sharePct, other: false }));
const rest = sorted.slice(ALLOCATION_SHOWN);
if (rest.length === 0) return top;
return [...top, { asset: "Other", valueUsd: sumExact(rest.map((l) => l.valueUsd)), sharePct: sumExact(rest.map((l) => l.sharePct)), other: true }];
}
function barWidth(sharePct ) {
if (isNegative(sharePct)) return "0%";
return compareExact(sharePct, "100") > 0 ? "100%" : `${sharePct}%`;
}
function metric(testid , label , value , unit ) {
return h("div", { class: "metric", "data-testid": testid }, h("span", { class: "metric-label type-caption" }, label), h("span", { class: "metric-value type-figure" }, h("span", null, value), unit ? h("span", { class: "metric-unit type-caption" }, unit) : null));
}
function months(value ) {
const p = decimalParts(value, 1, "floor");
return `${p.whole}.${p.fraction}`;
}
function treasuryView(d , env ) {
const nav = usdParts(d.navUsd, "halfEven");
const rows = allocationRows(d.allocation);
const breaches = d.breaches.map((e) => ruleView(e));
return h(
"article",
{ class: "card card-treasury", "data-testid": "c1", "data-card": "treasury" },
head(env, squadName(d.name, d.multisig), d.observedAt, d.observedAt),
h(
"div",
{ class: "cols" },
h(
"div",
{ class: "col col-a" },
h("div", { class: "nav", "data-testid": "c1-nav" }, h("span", { class: "placard type-placard" }, "NAV"), h("span", { class: "nav-value type-display", "data-fit": "narrow" }, h("span", { class: "nav-whole" }, `${nav.sign}${nav.symbol}${nav.whole}`), h("span", { class: "nav-cents" }, nav.cents))),
h(
"div",
{ class: "metrics", "data-fit": "metrics" },
metric("c1-reserves", "Reserves", usd(d.liquidReservesUsd, "halfEven")),
d.runwayMonths !== undefined && d.monthlySpendUsd !== undefined ? metric("c1-runway", "Runway", months(d.runwayMonths), `${NBSP}months`) : metric("c1-runway", "Runway", "Set spend"),
metric("c1-pending", "Pending", String(d.pendingCount), `${NBSP}proposals`),
),
h(
"div",
{ class: "breaches", "data-testid": "c1-breaches", "data-fit": "pills" },
...(breaches.length === 0
? [h("span", { class: "pill pill-pass type-tag" }, verdictGlyph("pass"), h("span", null, "All rules hold"))]
: breaches.map((b) => h("span", { class: "pill pill-stop type-tag", "data-testid": `c1-breach-${b.rule}` }, verdictGlyph("stop"), h("span", null, keepUnits(pillText(b)))))),
),
),
h(
"div",
{ class: "col col-b" },
h(
"div",
{ class: "alloc", "data-testid": "c1-allocation" },
h("h2", { class: "placard type-placard" }, "Allocation"),
...rows.map((r, i) =>
h(
"div",
{ class: "arow", "data-testid": r.other ? "c1-asset-Other" : `c1-asset-${r.asset}` },
h("span", { class: "arow-sym type-label" }, r.asset),
h("span", { class: "bar", role: "img", "aria-label": `${r.asset} ${percent(r.sharePct, 1, "halfEven")}` }, h("i", { class: `fill p-${PATTERNS[i % PATTERNS.length]}`, style: `width:${barWidth(r.sharePct)}` })),
h("span", { class: "arow-share type-mono-small" }, percent(r.sharePct, 1, "halfEven")),
h("span", { class: "arow-value type-mono-small" }, usd(r.valueUsd, "halfEven")),
),
),
),
),
),
foot(attribution(d.attribution, "c1-attribution"), link("c1-open", "Open in app", d.link)),
);
}
function kindWord(d ) {
if (d.proposalKind === "config") return "Settings change";
if (d.proposalKind === "batch") return "Batch";
const main = d.actions.find((a) => !SIDE_ACTIONS.has(a.kind)) ?? d.actions[0];
switch (main?.kind) {
case "transfer":
return "Send";
case "swap":
return "Swap";
case "perp.close":
return "Close";
case "perp.open":
case "perp.collateral":
case "perp.account":
return "Hedge";
case "config":
return "Settings change";
default:
return "Action";
}
}
function stripEdge(d ) {
if (d.status === "executed") return "done";
if (d.status === "rejected" || d.status === "cancelled") return "off";
if (d.verdict === "stop") return "stop";
if (d.status === "approved") return "pass";
return "wait";
}
function statusWord(d , env ) {
switch (d.status) {
case "active":
return "Voting";
case "approved":
return d.executableAt !== undefined && d.executableAt > env.now ? `Unlocks ${clock(d.executableAt, env.now, env.timeZone)}` : "Approved";
case "executed":
return "Executed";
case "rejected":
return "Rejected";
case "cancelled":
return "Cancelled";
default:
return "Draft";
}
}
function formationLayout(approved , rejected , threshold ) {
const n = Math.max(threshold, approved + rejected, 1);
const darts = [];
for (let i = 0; i < n; i++) {
const state = i < approved ? "approved" : i < approved + rejected ? "rejected" : "open";
darts.push({ x: i * 16 + (i >= threshold ? 3 : 0), state });
}
const gateX = threshold * 16 - 0.5;
const width = n * 16 - 4 + (n > threshold ? 3 : threshold === n ? 3 : 0);
return { darts, gateX, width };
}
function formationView(d , env ) {
const f = formationLayout(d.approvals.approved, d.approvals.rejected, d.approvals.threshold);
const met = d.approvals.approved >= d.approvals.threshold;
return h(
"svg:svg",
{ class: `formation${met ? " formation-met" : ""}`, viewBox: `0 0 ${f.width} 15`, width: String(f.width), height: "15", role: "img", "aria-label": `${d.approvals.approved} of ${d.approvals.threshold} approvals` },
...f.darts.map((x) => h("svg:path", { class: `dart dart-${x.state}`, d: env.paths.dart, transform: `translate(${x.x} 0)` })),
h("svg:path", { class: "gate", d: `M${f.gateX} 0V15` }),
);
}
function proposalView(d , env ) {
const verdict = d.verdict;
const lines = actionLines(d.actions, env.wording);
const sourceTimes = d.findings.flatMap((f) => f.sources.map((s) => s.observedAt));
const title = actionTitle(d.actions, env.wording);
const edge = stripEdge(d);
const finished = d.status === "executed" || d.status === "rejected" || d.status === "cancelled";
const coingecko = d.findings.some((f) => f.sources.some((s) => s.source === "coingecko"));
const flagged = d.flags.filter((f) => f.severity !== "info");
return h(
"article",
{ class: "card card-proposal", "data-testid": "c2", "data-card": "proposal", "data-edge": edge },
head(env, squadName(undefined, d.multisig), d.observedAt, oldest(d.observedAt, ...sourceTimes)),
h(
"div",
{ class: "strip" },
h(
"div",
{ class: "strip-head" },
h("span", { class: "idx type-mono", "data-testid": "c2-index" }, `#${d.index}`),
h("span", { class: "kind type-placard" }, kindWord(d)),
d.byAgent ? h("span", { class: "tag tag-machine type-tag" }, glyph("dartO", true), h("span", null, "Agent")) : null,
),
h("h1", { class: "title type-heading", "data-testid": "c2-title" }, keepUnits(title)),
h("div", { class: "vrow", "data-testid": "c2-verdict" }, chip(verdict), d.findings.length > 0 ? h("span", { class: `vnum type-figure vnum-${verdict}` }, keepUnits(verdictNumber(d.findings))) : null),
h(
"div",
{ class: "cols" },
h("div", { class: "col col-a" }, section(null, linesBlock(lines, "c2-actions"), flagsBlock(flagged))),
h("div", { class: "col col-b" }, section(null, findingsBlock(d.findings, "c2-findings", (f) => `c2-finding-${f.check}`))),
),
h(
"div",
{ class: "approvals", "data-testid": "c2-approvals" },
formationView(d, env),
h("span", { class: "appr-count type-mono-small" }, d.approvals.rejected > 0 && d.status === "rejected" ? `${d.approvals.rejected} rejected` : `${d.approvals.approved} of ${d.approvals.threshold}`),
h("span", { class: "status type-label", "data-testid": "c2-status" }, statusWord(d, env)),
),
),
foot(coingecko ? attribution(COINGECKO_ATTRIBUTION, "c2-attribution") : null, link("c2-open", finished ? "Open in OpenSquadron" : "Open in OpenSquadron to sign", d.link)),
);
}
function signedUsd(value ) {
return usd(value, "halfEven", "always");
}
function exposureRows(exposure ) {
return exposure
.filter((e) => compareExact(e.grossUsd, "0") !== 0 || compareExact(e.netUsd, "0") !== 0)
.map((e, i) => ({ e, i }))
.sort((a, b) => -compareExact(absExact(a.e.netUsd), absExact(b.e.netUsd)) || a.i - b.i)
.slice(0, EXPOSURE_SHOWN)
.map((x) => x.e);
}
function widthOf(value , max ) {
if (compareExact(max, "0") <= 0) return "0%";
const a = absExact(value);
const [wi = "0", wf = ""] = a.split(".");
const [mi = "0", mf = ""] = max.split(".");
const s = Math.max(wf.length, mf.length);
const av = BigInt(wi + wf.padEnd(s, "0"));
const mv = BigInt(mi + mf.padEnd(s, "0"));
const x = (av * 10000n) / mv;
const v = x > 10000n ? 10000n : x;
return `${v / 100n}.${(v % 100n).toString().padStart(2, "0")}%`;
}
function ruleRowView(v ) {
return h(
"li",
{ class: `rule${v.breach ? " rule-breach" : ""}`, "data-testid": `c3-rule-${v.rule}`, "data-state": v.breach ? "breach" : "pass" },
h("span", { class: "rule-name type-label" }, v.name, v.subject !== undefined && !v.current.startsWith(v.subject) ? h("span", { class: "rule-sub" }, ` ${v.subject}`) : null),
h("span", { class: `rtag type-tag ${v.onChain ? "rtag-chain" : "rtag-policy"}` }, v.onChain ? "On-chain" : "Policy"),
h("span", { class: "rule-cur type-body" }, keepUnits(v.current)),
h("span", { class: "rule-lim type-caption" }, keepUnits(v.limit)),
h("span", { class: "rule-state" }, verdictGlyph(v.breach ? "stop" : "pass", true), v.breach ? h("span", { class: "rule-word type-caption" }, "Breach") : null),
);
}
function pointView(label , p , testid ) {
const val = (name , text ) => h("span", { class: "hv type-mono-small" }, h("span", { class: "hl type-caption" }, name), h("span", null, text));
return h(
"div",
{ class: "hpoint", "data-testid": testid },
h("span", { class: "hlabel type-placard" }, label),
val("Spot", usd(p.spotUsd, "halfEven")),
val("Perp", signedUsd(p.perpUsd)),
val("Net", usd(p.netUsd, "halfEven")),
h("span", { class: "hpct type-caption" }, `Hedged ${percent(p.hedgePct, 0, "halfEven")}`),
);
}
function hedgeTitle(h0 ) {
const venue = h0.venue === "jupiter" ? "Jupiter" : h0.venue === "percolator" ? "Percolator" : "Phoenix";
const side = h0.side === "short" ? "Short" : "Long";
return h0.op === "close" ? `Close ${h0.side} ${h0.symbol} on ${venue}` : `${side} ${h0.symbol} on ${venue}`;
}
function bandView(hedge ) {
const band = hedge.band;
if (!band) return null;
const inBand = hedge.after.inBand;
return h(
"div",
{ class: "band", "data-testid": "c3-band" },
h(
"span",
{ class: "band-track", role: "img", "aria-label": `Band ${band.min}% to ${band.max}%` },
h("i", { class: "band-range", style: `left:${band.min}%;width:${band.max - band.min}%` }),
h("i", { class: "band-before", style: `left:${barWidth(hedge.before.hedgePct)}` }),
h("i", { class: "band-after", style: `left:${barWidth(hedge.after.hedgePct)}` }),
),
h("span", { class: "band-text type-caption" }, `Band ${band.min}%${NBSP}to${NBSP}${band.max}%`, inBand === undefined ? null : verdictGlyph(inBand ? "pass" : "stop", true)),
);
}
function riskActionWord(d ) {
const breaches = d.evaluations.filter((e) => e.state === "breach");
if (d.hedge === undefined && breaches.length === 0) return undefined;
const single = breaches.length > 0 && breaches.every((e) => e.rule.startsWith("singleAsset"));
return single ? "Draft rebalance" : "Draft hedge";
}
function riskPrompt(d ) {
if (d.hedge) return `Draft a hedge: ${hedgeTitle(d.hedge)}, ${usd(d.hedge.notionalUsd, "halfEven")}`;
const first = d.evaluations.find((e) => e.state === "breach");
const v = first ? ruleView(first) : undefined;
return v ? `Draft a fix for this breach: ${v.name} ${v.current}` : "Draft a hedge for this treasury";
}
function riskView(d , env ) {
const bandOf = d.hedge?.band ? { symbol: d.hedge.symbol , min: d.hedge.band.min, max: d.hedge.band.max } : undefined;
const all = d.evaluations.map((e) => ruleView(e, bandOf));
const breaches = all.filter((r) => r.breach);
const passing = all.filter((r) => !r.breach);
const exp = exposureRows(d.exposure);
const maxBar = exp.reduce((m, e) => (compareExact(absExact(e.spotUsd), m) > 0 ? absExact(e.spotUsd) : compareExact(absExact(e.perpUsd), m) > 0 ? absExact(e.perpUsd) : m), "0");
const word = riskActionWord(d);
return h(
"article",
{ class: "card card-risk", "data-testid": "c3", "data-card": "risk" },
head(env, squadName(undefined, d.multisig), d.observedAt, d.observedAt),
h(
"div",
{ class: `summary summary-${breaches.length > 0 ? "stop" : "pass"} type-label`, "data-testid": "c3-summary" },
verdictGlyph(breaches.length > 0 ? "stop" : "pass"),
h("span", null, breaches.length > 0 ? breachCount(breaches.length) : "All rules hold"),
),
h(
"div",
{ class: "cols" },
h(
"div",
{ class: "col col-a" },
section(null, h("ul", { class: "rules", "data-testid": "c3-rules" }, ...breaches.map(ruleRowView),
passing.length ? h("li", { class: "rule-more", "data-testid": "c3-passing" },
h("details", null,
h("summary", { class: "type-label" }, passing.length + (passing.length === 1 ? " passing rule" : " passing rules")),
h("ul", { class: "rules" }, ...passing.map(ruleRowView)))) : null)),
),
h(
"div",
{ class: "col col-b" },
exp.length === 0
? null
: section(
null,
h("div", { class: "ehead" }, h("h2", { class: "placard type-placard" }, "Exposure"), h("span", { class: "elegend type-caption" }, h("span", null, h("i", { class: "sw p-solid" }), "Spot"), h("span", null, h("i", { class: "sw p-hatch" }), "Perp"))),
h(
"div",
{ class: "exposure", "data-testid": "c3-exposure" },
...exp.map((e) =>
h(
"div",
{ class: "erow", "data-testid": `c3-exposure-${e.asset}` },
h("span", { class: "erow-sym type-label" }, e.asset),
h("span", { class: "ebars", "aria-hidden": "true" }, h("i", { class: "ebar p-solid", style: `width:${widthOf(e.spotUsd, maxBar)}` }), h("i", { class: "ebar p-hatch", style: `width:${widthOf(e.perpUsd, maxBar)}` })),
h("span", { class: "erow-net type-mono-small" }, usd(e.netUsd, "halfEven")),
h("span", { class: "erow-share type-mono-small" }, `${percent(absExact(e.navSharePct), 0, "halfEven")} of NAV`),
),
),
),
),
d.hedge
? h(
"details",
{ class: "hedge", "data-testid": "c3-hedge" },
h("summary", { class: "type-label" },
h("span", { class: "placard type-placard" }, "Preview "),
h("span", { class: "htitle" }, hedgeTitle(d.hedge)),
h("span", { class: "hmeta type-body" },
h("span", null, "Notional ", h("b", null, usd(d.hedge.notionalUsd, "halfEven"))),
h("span", null, "Fee ", h("b", null, usd(d.hedge.feeUsd, "halfEven"))))),
h("div", { class: "hpoints" }, h("div", { class: "hhead type-caption", "aria-hidden": "true" }, h("span", null), h("span", null, "Spot"), h("span", null, "Perp"), h("span", null, "Net"), h("span", null)), pointView("Before", d.hedge.before, "c3-hedge-before"), pointView("After", d.hedge.after, "c3-hedge-after")),
bandView(d.hedge),
)
: null,
),
),
foot(attribution(d.attribution, "c3-attribution"), word ? followUp("c3-draft", word, riskPrompt(d)) : null),
);
}
function draftKindWord(tool ) {
return tool === "draft_transfer" ? "Send" : tool === "draft_swap" ? "Swap" : "Hedge";
}
function simulationTag(d ) {
const s = d.simulation;
if (s?.verdict === "contradicted") return { id: "contradicted", text: "Contradicted", tone: "stop" };
if (s?.verdict === "confirmed" && s.scope === "innerAsVault" && !s.reason && !s.error) return { id: "simulated", text: "Simulated as vault", tone: "pass" };
return { id: "none", text: "Not simulated", tone: "review" };
}
function draftExpiry(d , env ) {
const left = d.expiresAt - env.now;
return left <= 0 ? { over: true, text: "Draft expired" } : { over: false, text: `Expires in ${countdown(left)}` };
}
function submitMode(d , env ) {
if (simulationTag(d).id === "contradicted") return "contradicted";
if (draftExpiry(d, env).over) return "expired";
if (d.submitWith === "wallet") return "wallet";
return "hold";
}
function holdLabel(d , ui ) {
if (ui.phase === "submitting") return "Submitting";
if (ui.phase === "done") return "Submitted";
if (ui.phase === "failed") return "Not submitted";
if (ui.phase === "holding") return "Keep holding";
return d.verdict === "stop" ? "Submit proposal anyway" : "Submit proposal";
}
function submitBlock(d , env , ui ) {
const mode = submitMode(d, env);
if (mode === "contradicted") return h("div", { class: "nothing type-label", "data-testid": "c4-nothing" }, verdictGlyph("stop"), h("span", null, "Simulation disagrees. Nothing to submit."));
if (mode === "expired" && ui.phase !== "done") {
return h("div", { class: "submit" }, h("span", { class: "expired type-label", "data-testid": "c4-expiry" }, "Draft expired"), followUp("c4-redraft", "Draft again", `Draft this again: ${draftTitle(d, env)}`));
}
if (mode === "wallet" || ui.walletLink !== undefined) {
return h("div", { class: "submit" },
link("c4-wallet-link", "Open in OpenSquadron to propose", ui.walletLink ?? d.link),
h("span", { class: "expiry type-mono-small", "data-testid": "c4-expiry" }, draftExpiry(d, env).text));
}
const stop = d.verdict === "stop";
const locked = stop && !ui.ack && ui.phase === "idle";
const done = ui.phase === "done";
const failed = ui.phase === "failed";
const expiry = draftExpiry(d, env);
const result =
done
? h("div", { class: "result type-label", "data-testid": "c4-result" }, h("span", null, ui.result?.index !== undefined ? `Proposal #${ui.result.index}` : "Proposal created"), link("c4-result-open", "Open in OpenSquadron", ui.result?.link ?? d.link))
: failed
? h("div", { class: "result result-failed type-label", "data-testid": "c4-result" }, h("span", null, ui.reason ?? "Could not submit."), followUp("c4-redraft", "Draft again", `Draft this again: ${draftTitle(d, env)}`))
: null;
return h(
"div",
{ class: "submit" },
stop && ui.phase === "idle" ? h("label", { class: "ack type-label" }, h("input", { type: "checkbox", "data-testid": "c4-ack", "data-action": "ack", ...(ui.ack ? { checked: "checked" } : {}) }), h("span", null, "I read the warning above")) : null,
h(
"button",
{ type: "button", class: `hold type-button hold-${ui.phase}`, "data-testid": "c4-hold", "data-action": "hold", "data-long": stop ? "1" : "0", ...(locked || ui.phase === "submitting" || done || failed ? { disabled: "disabled" } : {}) },
h("i", { class: "hold-fill", style: `transform:scaleX(${ui.phase === "holding" ? ui.hold : 0})` }),
h("span", { class: "hold-label", "data-testid": "c4-hold-label" }, holdLabel(d, ui)),
),
ui.phase === "idle" || ui.phase === "holding"
? h("div", { class: "proposer type-caption" }, glyph("dartO", true), h("span", null, "Proposed by Treasury agent"), h("span", null, "Signers vote next"))
: null,
done || failed ? null : h("span", { class: "expiry type-mono-small", "data-testid": "c4-expiry" }, expiry.text),
result,
);
}
function requested(d ) {
const request = d.request;
switch (request.tool) {
case "draft_transfer": {
const a = request.args;
return ["Send " + a.amount + " " + shortKey(a.mint), "Recipient " + shortKey(a.to)];
}
case "draft_swap": {
const a = request.args;
return ["Swap " + a.sellAmount + " " + shortKey(a.sellMint), "Receive " + shortKey(a.buyMint), "Get a fresh quote before proposing."];
}
case "draft_perp_order": {
const a = request.args;
return [(a.op === "close" ? "Close " : "Open ") + a.symbol + " " + a.side, "Notional $" + a.notionalUsd,
...(a.collateralUsd ? ["Collateral $" + a.collateralUsd] : []), "Confirm the market and price in the app."];
}
}
}
function draftTitle(d , env ) {
return actionTitle(d.actions, env.wording) || requested(d)[0] ;
}
function draftView(d , env , ui = DRAFT_IDLE) {
const lines = d.actions.length ? actionLines(d.actions, env.wording) : requested(d).slice(1);
const sim = simulationTag(d);
const coingecko = d.findings.some((f) => f.sources.some((s) => s.source === "coingecko"));
const sourceTimes = d.findings.flatMap((f) => f.sources.map((s) => s.observedAt));
const title = draftTitle(d, env);
return h(
"article",
{ class: "card card-draft", "data-testid": "c4", "data-card": "draft" },
head(env, squadName(undefined, d.multisig), d.observedAt, oldest(d.observedAt, ...sourceTimes)),
h(
"div",
{ class: "draft-head" },
h("span", { class: "placard type-placard" }, "Draft"),
h("span", { class: "kind type-placard" }, draftKindWord(d.request.tool)),
h("span", { class: "vault type-placard" }, `Vault ${d.vaultIndex}`),
),
h("h1", { class: "title type-heading", "data-testid": "c4-title" }, keepUnits(title)),
h("div", { class: "vrow", "data-testid": "c4-verdict" }, chip(d.verdict), d.findings.length > 0 ? h("span", { class: `vnum type-figure vnum-${d.verdict}` }, keepUnits(verdictNumber(d.findings))) : null),
h(
"div",
{ class: "cols" },
h("div", { class: "col col-a" }, findingsBlock(d.findings, "c4-findings", (f) => `c4-finding-${f.check}`)),
h("div", { class: "col col-b" }, linesBlock(lines, "c4-actions"), h("span", { class: `tag tag-${sim.tone} type-tag`, "data-testid": "c4-sim-tag" }, verdictGlyph(sim.tone), h("span", null, sim.text))),
),
submitBlock(d, env, ui),
foot(coingecko ? attribution(COINGECKO_ATTRIBUTION, "c4-attribution") : null),
);
}
function cardView(data , env , ui = DRAFT_IDLE) {
switch (data.kind) {
case "treasury":
return treasuryView(data, env);
case "proposal":
return proposalView(data, env);
case "risk":
return riskView(data, env);
case "draft":
return draftView(data, env, ui);
}
}

// ---- bridge
function connectFrame(update ) {
if (window.parent === window) return;
const view = {};
const peer = window.parent;
const protocolVersion = "2026-01-26";
let origin ;
let ready = false;
let sequence = 0;
let closed = false;
const pending = new Map ();
const post = (fields ) => {
if (!closed) peer.postMessage({ jsonrpc: "2.0", ...fields }, !origin || origin === "null" ? "*" : origin);
};
const call = (method , params ) => new Promise((resolve, reject) => {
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
const context = (value ) => {
if (value && typeof value === "object" && "theme" in value && (value.theme === "light" || value.theme === "dark")) view.theme = value.theme;
};
const receive = (e ) => {
if (e.source !== peer || closed || (origin !== undefined && e.origin !== origin)) return;
const data = e.data ;
if (!data || data.jsonrpc !== "2.0") return;
if (!data.method && typeof data.id === "number") {
const resolve = pending.get(data.id);
if (!resolve) return;
origin ??= e.origin;
resolve(data.result, !!data.error);
return;
}
if (!ready) return;
const params = data.params ;
switch (data.method) {
case "ui/notifications/tool-result":
view.toolOutput = params?.isError ? null : params?.structuredContent;
view.toolResponseMetadata = params?._meta ?? null;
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
const init = result ;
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

// ---- app
let frame ;
function host() {
return ((window ).openai ?? frame ?? {}) ;
}
const PHASES = ["idle", "holding", "submitting", "done", "failed"] ;
function restoreUi(raw ) {
const phase = PHASES.find((p) => p === raw?.phase) ?? "idle";
const ui = { ack: raw?.ack === true, phase: phase === "submitting" ? "idle" : phase, hold: typeof raw?.hold === "number" ? Math.min(1, Math.max(0, raw.hold)) : 0 };
if (raw?.result && typeof raw.result.link === "string") ui.result = { link: raw.result.link, ...(typeof raw.result.index === "string" ? { index: raw.result.index } : {}) };
if (typeof raw?.reason === "string") ui.reason = raw.reason.slice(0, 120);
if (typeof raw?.walletLink === "string") ui.walletLink = raw.walletLink;
return ui;
}
function readSubmitResult(res ) {
let r = res;
if (r && typeof r === "object" && "structuredContent" in r && (r ).structuredContent) r = (r ).structuredContent;
else if (r && typeof r === "object" && "result" in r && typeof (r ).result === "string") {
try {
r = JSON.parse((r ).result);
} catch {
return { error: true };
}
}
if (!r || typeof r !== "object") return { error: true };
const o = r ;
if (o.isError === true) return { error: true };
const text = (v ) => (typeof v === "string" ? v : undefined);
return { outcome: text(o.outcome), link: text(o.link), index: text(o.index), reason: text(o.reason), error: o.outcome !== "proposed" && o.outcome !== "openInApp" };
}
function cssMs(name , fallback ) {
return parseDuration(getComputedStyle(document.documentElement).getPropertyValue(name), fallback);
}
function envNow() {
const css = getComputedStyle(document.documentElement);
const read = (name ) => css.getPropertyValue(name).trim();
return {
now: Date.now(),
wording: WORDING_TABLE,
paths: { mark: ["--mark-darts-north", "--mark-darts-west", "--mark-darts-east", "--mark-darts-south"].map(read), dart: read("--signer-dart") },
};
}
function boot() {
const root = document.getElementById("card");
if (!root) return;
let ui = { ...DRAFT_IDLE };
let activeId ;
let revision = 0;
let timer ;
const readData = () => {
const d = host().toolOutput ;
return d && typeof d === "object" && d.kind === CARD_KIND ? (d ) : null;
};
const identify = () => {
const data = readData();
return data?.kind === "draft" ? data.draftId : undefined;
};
const report = () => {
const hgt = Math.ceil(document.documentElement.getBoundingClientRect().height);
host().notifyIntrinsicHeight?.(hgt);
};
const fit = () => {
for (const el of root.querySelectorAll ("[data-fit=narrow]")) {
el.classList.remove("narrow", "tight");
if (el.scrollWidth > el.clientWidth) el.classList.add("narrow");
if (el.scrollWidth > el.clientWidth) el.classList.add("tight");
}
for (const box of root.querySelectorAll ("[data-fit=metrics]")) {
box.classList.remove("narrow", "tight");
const wraps = () => new Set([...box.children].map((c) => (c ).offsetTop)).size > 1;
if (wraps()) box.classList.add("narrow");
if (wraps()) box.classList.add("tight");
}
for (const box of root.querySelectorAll ("[data-fit=pills]")) {
const pills = [...box.querySelectorAll (".pill:not(.pill-more)")];
for (const p of pills) p.hidden = false;
box.querySelector(".pill-more")?.remove();
const rowCount = (items ) => new Set(items.map((p) => p.offsetTop)).size;
if (rowCount(pills) <= 2) continue;
const more = document.createElement("span");
more.className = "pill pill-more pill-stop type-tag";
more.setAttribute("data-testid", "c1-breaches-more");
box.appendChild(more);
let shown = pills.length;
while (shown > 0) {
shown -= 1;
pills[shown] .hidden = true;
more.textContent = `+${pills.length - shown}`;
if (rowCount([...pills.slice(0, shown), more]) <= 2) break;
}
}
};
const render = () => {
const d = readData();
const theme = host().theme;
document.documentElement.setAttribute("data-theme", theme === "dark" ? "dark" : "light");
if (!d) {
root.replaceChildren();
report();
return;
}
try {
root.replaceChildren(mountNode(document, cardView(d, envNow(), ui)));
} catch {
root.replaceChildren();
}
fit();
report();
};
const persist = () => {
if (ui.phase === "holding" || ui.phase === "submitting") return;
void host().setWidgetState?.({ draftId: activeId, draftUi: { ack: ui.ack, phase: ui.phase, hold: 0, result: ui.result, reason: ui.reason, walletLink: ui.walletLink } });
};
root.addEventListener("click", (ev) => {
const el = (ev.target )?.closest ("[data-action]");
if (!el) return;
if (el.dataset.testid === "c4-wallet-link") {
const d = readData();
if (!d || d.kind !== "draft" || d.draftId !== activeId || Date.now() >= d.expiresAt) {
ev.preventDefault(); render(); return;
}
}
if (el.dataset.action === "open") {
const href = el.dataset.href;
if (href && host().openExternal) {
ev.preventDefault();
host().openExternal?.({ href });
}
} else if (el.dataset.action === "followup") {
const prompt = el.dataset.prompt;
if (prompt) void host().sendFollowUpMessage?.({ prompt });
}
});
root.addEventListener("change", (ev) => {
const el = ev.target ;
if (el?.dataset.action === "ack") {
ui = { ...ui, ack: el.checked };
render();
persist();
}
});
let raf = 0;
let started = 0;
let duration = 0;
let holding = null;
const setHoldLabel = (btn , text ) => {
const label = btn.querySelector(".hold-label");
if (label) label.textContent = text;
};
const finishHold = async () => {
const d = readData();
const ready = d?.kind === "draft" && d.draftId === activeId && submitMode(d, envNow()) === "hold"
&& (d.verdict !== "stop" || ui.ack) && holding?.isConnected && !document.hidden;
holding = null;
if (!ready) { ui = { ...DRAFT_IDLE }; render(); return; }
const current = revision;
ui = { ...ui, phase: "submitting", hold: 1 };
render();
(navigator ).vibrate?.(10);
const meta = host().toolResponseMetadata ?? {};
const code = meta["opensquadron/confirmCode"];
const draftId = meta["opensquadron/draftId"];
const fail = (reason ) => {
if (revision !== current) return;
ui = { ...ui, phase: "failed", hold: 0, reason };
render();
persist();
};
if (typeof code !== "string" || !code || !host().callTool || draftId !== d.draftId ||
meta["opensquadron/expiresAt"] !== d.expiresAt) return fail("Review a fresh draft before submitting.");
try {
const res = readSubmitResult(await host().callTool?.("submit_proposal", { multisig: d.multisig, draftId, confirmCode: code }));
if (revision !== current) return;
if (res.error) return fail(res.reason?.slice(0, 120) ?? "Could not submit.");
if (res.outcome === "openInApp") {
ui = { ...ui, phase: "idle", hold: 0, walletLink: res.link ?? d.link };
} else {
ui = { ...ui, phase: "done", hold: 0, result: { link: res.link ?? d.link, ...(res.index !== undefined ? { index: res.index } : {}) } };
}
render();
persist();
} catch {
fail("Could not submit.");
}
};
const tickHold = () => {
if (!holding) return;
const p = holdProgress(performance.now() - started, duration);
const fill = holding.querySelector (".hold-fill");
if (fill) fill.style.transform = `scaleX(${p})`;
if (p >= 1) void finishHold();
else raf = requestAnimationFrame(tickHold);
};
const beginHold = (btn ) => {
if (holding || (btn ).disabled) return;
holding = btn;
duration = btn.dataset.long === "1" ? cssMs("--motion-hold-to-confirm-long", 2400) : cssMs("--motion-hold-to-confirm", 1100);
started = performance.now();
ui = { ...ui, phase: "holding" };
btn.classList.add("hold-holding");
setHoldLabel(btn, "Keep holding");
const fill = btn.querySelector (".hold-fill");
if (fill) fill.style.transition = "none";
raf = requestAnimationFrame(tickHold);
};
const cancelHold = () => {
const btn = holding;
if (!btn) return;
holding = null;
cancelAnimationFrame(raf);
ui = { ...ui, phase: "idle", hold: 0 };
btn.classList.remove("hold-holding");
const fill = btn.querySelector (".hold-fill");
if (fill) {
fill.style.transition = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "none" : "transform var(--motion-fast) var(--motion-ease-out)";
fill.style.transform = "scaleX(0)";
}
const d = readData();
if (d && d.kind === "draft") setHoldLabel(btn, d.verdict === "stop" ? "Submit proposal anyway" : "Submit proposal");
};
window.addEventListener("blur", cancelHold);
document.addEventListener("visibilitychange", () => { if (document.hidden) cancelHold(); });
root.addEventListener("focusout", cancelHold);
const holdButton = (ev ) => (ev.target )?.closest ("[data-action=hold]") ?? null;
root.addEventListener("pointerdown", (ev) => {
const btn = holdButton(ev);
if (btn && (ev ).button === 0) beginHold(btn);
});
for (const type of ["pointerup", "pointercancel", "pointerleave"]) {
root.addEventListener(type, (ev) => {
if (holding && (holdButton(ev) === holding || type !== "pointerleave")) cancelHold();
}, true);
}
root.addEventListener("contextmenu", (ev) => {
if (holdButton(ev)) ev.preventDefault();
});
root.addEventListener("keydown", (ev) => {
const btn = holdButton(ev);
const k = (ev ).key;
if (!btn || (k !== " " && k !== "Enter")) return;
ev.preventDefault();
if (!(ev ).repeat) beginHold(btn);
});
root.addEventListener("keyup", (ev) => {
const k = (ev ).key;
if (holding && (k === " " || k === "Enter")) cancelHold();
});
const tick = () => {
const d = readData();
if (!d || d.kind !== "draft") return;
if (holding && Date.now() < d.expiresAt) return;
if (holding) cancelHold();
const e = draftExpiry(d, { now: Date.now() });
const el = root.querySelector("[data-testid=c4-expiry]");
if (e.over && ui.phase !== "done" && el && !el.classList.contains("expired")) render();
else if (el && el.tagName === "SPAN" && !e.over) el.textContent = e.text;
};
timer = window.setInterval(tick, 1000);
void timer;
const refresh = () => {
cancelHold();
const id = identify();
if (id !== activeId) {
activeId = id;
revision++;
const stored = host().widgetState;
ui = restoreUi(id && stored?.draftId === id ? stored.draftUi : undefined);
if (ui.phase === "holding") ui = { ...DRAFT_IDLE };
}
render();
};
window.addEventListener("openai:set_globals", refresh);
if (!(window ).openai) frame = connectFrame(refresh);
if (typeof ResizeObserver !== "undefined") new ResizeObserver(report).observe(document.documentElement);
refresh();
void document.fonts?.ready.then(() => {
fit();
report();
});
}
if (typeof document !== "undefined" && typeof CARD_KIND !== "undefined") boot();
