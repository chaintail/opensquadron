import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { CARD_IDS, CARD_MAX_BYTES, POLICY_RULES, worstVerdict } from "@opensquadron/contracts/agentic";
import type { CardData, DraftCard, ProposalCard, TreasuryCard } from "@opensquadron/contracts/agentic";
import { RISK_CODES } from "@opensquadron/contracts";
import type { DecodedAction } from "@opensquadron/contracts";
import { WORDING, decodeInstruction, describe } from "@opensquadron/decode";
import * as kit from "@opensquadron/ui-web";
import { buildClientSource, GENERATED_PATH } from "./build.ts";
import { age, clock, countdown, shortKey } from "./client/time.ts";
import { NBSP, compareExact, decimalParts, keepUnits, percent, sumExact, usd, usdParts } from "./client/exact.ts";
import { holdProgress, parseDuration } from "./client/hold.ts";
import { byTestId, findAll, textOf } from "./client/vnode.ts";
import type { VNode } from "./client/vnode.ts";
import { describeAction, shortenKeys } from "./client/words.ts";
import { RULE_DEFS, ruleView } from "./client/rules.ts";
import { checkRow, decidingFinding, verdictNumber, worstFirst } from "./client/checks.ts";
import { COINGECKO_ATTRIBUTION, DRAFT_IDLE, FLAG_TITLES, allocationRows, cardView, draftExpiry, holdLabel, safeHref, simulationTag, submitMode } from "./client/views.ts";
import type { CardEnv } from "./client/views.ts";
import { readSubmitResult, restoreUi } from "./client/app.ts";
import { STATES, STATE_NOW } from "./states.ts";
import { CARD_FONT_MAX_BYTES, CARD_REST_MAX_BYTES, cardTemplate, cardTemplateInfo, pruneTokens, usedFaces } from "./server.ts";

const env: CardEnv = { now: STATE_NOW, timeZone: "UTC", wording: WORDING, paths: { mark: ["M0 0"], dart: "M0 0" } };
const state = <T extends CardData>(name: string): T => STATES[name]!.data as T;
const view = (name: string, ui = STATES[name]!.ui): VNode => cardView(STATES[name]!.data, env, ui);
const text = (n: VNode, id: string): string => textOf(byTestId(n, id) ?? "");

// ---- the template ----

test("each template is one self-contained file under the size limits", () => {
  for (const id of CARD_IDS) {
    const t = cardTemplateInfo(id);
    assert.ok(t.bytes <= CARD_MAX_BYTES, `${id} ${t.bytes} bytes`);
    assert.ok(t.fontBytes <= CARD_FONT_MAX_BYTES, `${id} fonts ${t.fontBytes} bytes`);
    assert.ok(t.restBytes <= CARD_REST_MAX_BYTES, `${id} rest ${t.restBytes} bytes`);
    assert.equal(t.bytes, Buffer.byteLength(cardTemplate(id)));
  }
});

test("a template inlines only the faces its type sets, from the card subsets", () => {
  const coverage: { faces: string[]; codePoints: number[] } = JSON.parse(readFileSync(new URL("./fonts/coverage.json", import.meta.url), "utf8"));
  for (const id of CARD_IDS) {
    const t = cardTemplateInfo(id);
    assert.deepEqual(t.faces, ["OSSans-Light", "OSSans-Regular", "OSSans-Semibold", "OSSans-Bold", "OSMono-Regular"], id);
    for (const face of t.faces) assert.ok(coverage.faces.includes(face), `${face} has no card subset`);
    const css = /<style>([\s\S]*?)<\/style>/.exec(t.html)?.[1] ?? "";
    assert.equal(css.match(/@font-face/g)?.length, t.faces.length, `${id}: an @font-face without its font`);
  }
  const faces = usedFaces(":root{--f:\"A\", serif;--m:\"M\", monospace;--w:600}\n.type-x{font-family: var(--f); font-weight: var(--w)}", "html{font-family:var(--f)}\n.c b{font-weight:700}\n.k{font-family:var(--m)}");
  assert.deepEqual([...faces].sort(), ["A 400", "A 600", "A 700", "M 400"]);
});

test("a template makes no outside request and writes no markup", () => {
  const allowedUrls = new Set(["http://www.w3.org/2000/svg", COINGECKO_ATTRIBUTION.url]);
  for (const id of CARD_IDS) {
    const html = cardTemplate(id);
    const noData = html.replace(/data:[a-z/0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, "data:");
    for (const url of noData.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\\]+/gi) ?? []) assert.ok(allowedUrls.has(url), `${id}: ${url}`);
    for (const bad of [/\bsrc\s*=/i, /<link\b/i, /<img\b/i, /<iframe\b/i, /@import/i, /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /sendBeacon/, /\bimport\s*\(/, /\burl\((?!["']?data:)/]) assert.ok(!bad.test(noData), `${id}: ${bad}`);
    for (const bad of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function/, /DOMParser/, /createContextualFragment/, /\.srcdoc/, /\.setAttribute\(\s*["']on/]) assert.ok(!bad.test(noData), `${id}: ${bad}`);
    assert.equal(/<script/g.exec(html) !== null, true);
    assert.equal(html.match(/<script/g)?.length, 1, "one script");
    assert.equal(html.match(/<\/script>/g)?.length, 1);
  }
});

test("the client script is current and loads on its own", () => {
  const built = buildClientSource();
  assert.equal(readFileSync(GENERATED_PATH, "utf8"), built, "client.generated.js is stale; run build.ts");
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("./build.ts", import.meta.url).pathname, "--check"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  // Without a document the script only defines its functions and starts nothing.
  assert.doesNotThrow(() => runInNewContext(`const CARD_KIND="treasury";const WORDING_TABLE={};${built}`, {}));
});

test("pruning keeps the variables the card reads and the classes it uses, and follows references", () => {
  const css = ":root {\n  --a: 1px;\n  --b: var(--a);\n  --unused: 2px;\n  color-scheme: light;\n}\n.type-x {\n  font-size: var(--b);\n}\n.type-y {\n  font-size: var(--unused);\n}\n";
  const out = pruneTokens(css, "x{margin:var(--a)} class type-x");
  assert.ok(out.includes("--a:") && out.includes(".type-x") && out.includes("color-scheme"));
  assert.ok(!out.includes("--unused") && !out.includes(".type-y"));
  const real = cardTemplate("treasury");
  assert.ok(real.includes("--mark-darts-north") && real.includes("--signer-dart") && real.includes("--motion-hold-to-confirm-long"), "names the script reads");
});

// ---- formats ----

test("formats equal the kit's", () => {
  for (const v of ["319.53", "0", "1234567.895", "-1.2", "59.84", "0.005"]) {
    for (const r of ["halfEven", "floor", "ceil", "towardZero", "awayFromZero"] as const) {
      assert.equal(usd(v, r), kit.usd(v, r));
      assert.equal(usd(v, r, "always"), kit.usd(v, r, "always"));
      assert.deepEqual(usdParts(v, r), kit.usdParts(v, r));
      assert.deepEqual(decimalParts(v, 1, r), kit.decimalParts(v, 1, r));
      assert.equal(percent(v, 1, r), kit.percent(v, 1, r));
    }
    assert.equal(compareExact(v, "1"), kit.compareExact(v, "1"));
  }
  assert.equal(sumExact(["1.5", "2.25", "-0.75"]), kit.sumExact(["1.5", "2.25", "-0.75"]));
  assert.equal(keepUnits("46,180 USDC in 4 min"), kit.keepUnits("46,180 USDC in 4 min"));
  for (const ms of [0, 999, 12_000, 59_999, 60_000, 3_600_000, 200_000_000]) assert.equal(age(ms), kit.age(ms));
  for (const ms of [0, 1, 999, 42_000, 272_000, 3_723_000]) assert.equal(countdown(ms), kit.countdown(ms));
  assert.equal(shortKey("5Fq2mKzXw3HpTcYb8nVdA7rLe4uJgQs9RtZxCvEyWd8K"), kit.shortKey("5Fq2mKzXw3HpTcYb8nVdA7rLe4uJgQs9RtZxCvEyWd8K"));
  const at = Date.UTC(2026, 11, 3, 14, 2);
  assert.equal(clock(at, at + 1000, "UTC"), "14:02");
  assert.equal(clock(at, at + 86_400_000, "UTC"), kit.clock(at, at + 86_400_000, "UTC"));
  assert.equal(clock(at, Date.UTC(2027, 0, 1), "UTC"), kit.clock(at, Date.UTC(2027, 0, 1), "UTC"));
  for (const [e, d] of [[0, 1100], [550, 1100], [2000, 1100], [5, 0]]) assert.equal(holdProgress(e!, d!), kit.holdProgress(e!, d!));
  assert.deepEqual(["1100ms", "1.1s", "2400ms", "250ms", "x"].map((d) => parseDuration(d, 7)), [1100, 1100, 2400, 250, 7]);
});

test("the wording port gives the lines the apps show, for every action kind", () => {
  const A = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 };
  const S = { mint: "SOL" as const, symbol: "SOL", decimals: 9 };
  const k = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";
  const actions: DecodedAction[] = [
    { kind: "transfer", asset: A, from: k, to: "7xKpDZPVjJ6w7q5s3Y9u8bYb2QoJ4Fx1kT6nVhC93Rm2", amount: "5.00" },
    { kind: "swap", sell: S, buy: A, sellAmount: "1.0000", minBuyAmount: "127.53", route: "Orca" },
    { kind: "perp.open", venue: "jupiter", market: "SOL-PERP", side: "short", sizeUsd: "130.00", collateral: { asset: A, amount: "20" }, limitPrice: "129.60", settle: "keeper", account: k },
    { kind: "perp.open", venue: "phoenix", market: "SOL-PERP", side: "long", sizeBase: "2", limitPrice: "131", settle: "sync", account: k },
    { kind: "perp.close", venue: "percolator", market: "BTC-PERP", side: "long", sizeUsd: "50", limitPrice: "90000", settle: "sync", account: k },
    { kind: "perp.collateral", venue: "jupiter", direction: "deposit", asset: A, amount: "10", account: k },
    { kind: "perp.collateral", venue: "jupiter", direction: "withdraw", asset: A, amount: "10", account: k },
    { kind: "perp.account", venue: "phoenix", op: "create", account: k },
    { kind: "perp.account", venue: "phoenix", op: "close", account: k },
    ...(["addMember", "removeMember", "changeThreshold", "setTimeLock", "setRentCollector", "addSpendingLimit", "removeSpendingLimit"] as const).map((op) => ({ kind: "config" as const, op, before: "2", after: "3" })),
    { kind: "config", op: "addSpendingLimit", before: "", after: "1 SOL per day (24 hours) from vault 0\nSpenders · " + k },
    { kind: "config", op: "removeSpendingLimit", before: "", after: k },
    { kind: "token.authority", op: "approve", account: k, to: k },
    { kind: "token.authority", op: "setAuthority", account: k },
    { kind: "token.authority", op: "closeAccount", account: k, to: k },
    { kind: "system.takeover", op: "assign", account: k, to: k },
    { kind: "system.takeover", op: "allocate", account: k },
    { kind: "account.create", detail: "d" },
    { kind: "token.account.create", detail: "d" },
    { kind: "compute.budget", detail: "d" },
    { kind: "memo", detail: "hello" },
    { kind: "unknown", programId: k, accounts: [], dataHex: "ab".repeat(80) },
  ];
  for (const a of actions) assert.deepEqual(describeAction(a, WORDING), describe(a), a.kind);
  assert.equal(shortenKeys("To 7xKpDZPVjJ6w7q5s3Y9u8bYb2QoJ4Fx1kT6nVhC93Rm2"), "To 7xKp…3Rm2");
  assert.equal(shortenKeys("Send 5 USDC to 7xKp...3Rm2"), "Send 5 USDC to 7xKp…3Rm2");
  const hex = "a1b2c3d4e5f6a7b8c9d1e2f3a4b5c6d7e8f9a1b2";
  assert.equal(shortenKeys(`Data ${hex}`), `Data ${hex}`);
});

test("the rule table is the contract's", () => {
  for (const [id, def] of Object.entries(POLICY_RULES)) {
    const mine = RULE_DEFS[id];
    assert.ok(mine, id);
    assert.equal(mine.onChain, def.onChain, id);
    assert.equal(mine.unit, def.unit, id);
    assert.equal(mine.bound, def.bound, id);
  }
  assert.deepEqual(Object.keys(RULE_DEFS).sort(), Object.keys(POLICY_RULES).sort());
  for (const code of RISK_CODES) assert.ok(FLAG_TITLES[code], code);
});

test("rules read in the words of the policy screen", () => {
  const v = (rule: string, current: string, limit: string, onChain = false, state: "pass" | "breach" = "pass") => ruleView({ rule, state, current, limit, onChain });
  assert.deepEqual([v("runway", "8", "6").name, v("runway", "8", "6").current, v("runway", "8", "6").limit], ["Runway", `8.0${NBSP}months`, `min 6${NBSP}months`]);
  assert.equal(v("runway", "5.96", "6", false, "breach").current, `5.9${NBSP}months`, "a breach is never rounded into a pass");
  assert.equal(v("singleAsset:SOL", "81.3", "60", false, "breach").current, "SOL 81.3%");
  assert.equal(v("singleAsset:SOL", "81", "60").limit, "max 60%");
  assert.equal(v("executionDiscount", "50", "50").current, "0.50%");
  assert.equal(v("providerSpread", "100", "100").limit, "max 1.00%");
  assert.equal(v("hedgeBand:SOL", "35", "50").current, `SOL 35%${NBSP}hedged`);
  assert.equal(v("hedgeBand:SOL", "35", "50").limit, "min 50%");
  assert.equal(ruleView({ rule: "hedgeBand:SOL", state: "pass", current: "55", limit: "65", onChain: false }, { symbol: "SOL", min: 50, max: 65 }).limit, "50% to 65%");
  assert.equal(v("leverage", "1.2", "2").current, "1.20x");
  assert.equal(v("agentDailyProposals", "1", "3").current, `1${NBSP}today`);
  assert.equal(v("timeLock", "60", "60", true).current, `60${NBSP}s`);
  assert.equal(v("agentPermission", "1", "1", true).current, "Propose only");
  assert.equal(v("agentPermission", "3", "1", true, "breach").current, "Can vote");
  assert.equal(v("agentPermission", "5", "1", true, "breach").current, "Can execute");
  assert.equal(v("threshold", "2", "2", true).onChain, true);
  assert.equal(v("unknownRule", "1", "2").name, "unknownRule");
});

// ---- findings ----

test("check rows carry the deciding number in the words of the intelligence screen", () => {
  const f = (check: string, verdict: "pass" | "review" | "stop", inputs: Record<string, string>, title = "t") => checkRow({ check, verdict, title, inputs, sources: [] });
  assert.deepEqual(f("market.swapMinimum", "stop", { underReferencePct: "1.9" }), { check: "market.swapMinimum", verdict: "stop", title: "Minimum received", number: "1.9% under market" });
  assert.equal(f("market.swapMinimum", "pass", { underReferencePct: "0.04" }).number, "0.04% under market");
  assert.equal(f("market.swapMinimum", "pass", { underReferencePct: "-0.3" }).number, "0.3% above market");
  assert.equal(f("market.perpLimit", "stop", { adversePct: "2.6" }).number, "2.6% from market");
  assert.equal(f("market.poolDepth", "review", { tradeSharePct: "2.4" }).number, "Trade 2.4% of pool");
  assert.equal(f("market.providerSpread", "review", { widestBps: "120" }).number, "1.20% apart");
  assert.equal(f("recipient.novelty", "review", {}).number, "New recipient");
  assert.equal(f("recipient.novelty", "pass", {}).number, "Paid before");
  assert.equal(f("treasury.share", "review", { sharePct: "31" }).number, "31% of NAV");
  assert.equal(f("data.stale", "review", { agesMs: "[6000,360000]" }).number, `6${NBSP}min old`);
  assert.equal(f("data.stale", "pass", { maxAgeMs: "60000" }).number, `All under${NBSP}60${NBSP}s`);
  assert.equal(f("simulation.verdict", "stop", {}, "Simulation contradicts the decoded actions").number, "Contradicted");
  assert.equal(f("endpoint.mismatch", "stop", {}).number, "Disagree");
  assert.equal(f("agent.configProposal", "review", { creatorKind: "unknown" }).title, "Proposer role unknown");
  assert.equal(f("agent.configProposal", "stop", { creatorKind: "agent" }).number, "Agent wants a settings change");
  assert.equal(f("something.new", "review", {}, "Own title").title, "Own title");
  assert.equal(f("something.new", "review", {}).number, undefined);
});

test("findings sort worst first and the verdict line names the one that decided", () => {
  const mk = (check: string, verdict: "pass" | "review" | "stop") => ({ check, verdict, title: check, inputs: {}, sources: [] });
  const list = [mk("a", "pass"), mk("b", "review"), mk("c", "stop"), mk("d", "review")];
  assert.deepEqual(worstFirst(list).map((x) => x.check), ["c", "b", "d", "a"]);
  assert.equal(decidingFinding(list)?.check, "c");
  assert.equal(decidingFinding([mk("a", "pass")]), undefined);
  assert.equal(verdictNumber([mk("a", "pass"), mk("b", "pass")]), "2 of 2 passed");
  assert.equal(worstVerdict(list), "stop");
});

// ---- C1 ----

test("C1: the top 5 assets by value and the rest as Other, summed exactly", () => {
  const rows = allocationRows(state<TreasuryCard>("c1-many-assets").allocation);
  assert.deepEqual(rows.map((r) => r.asset), ["SOL", "USDC", "JUP", "JTO", "BONK", "Other"]);
  const other = rows[5]!;
  assert.equal(other.valueUsd, sumExact(["150.00", "132.50", "80.20", "50.80"]));
  assert.equal(other.valueUsd, "413.5");
  assert.equal(other.sharePct, "9.6");
  assert.ok(other.other);
  assert.equal(allocationRows(state<TreasuryCard>("c1-default").allocation).length, 2);
  const unsorted = allocationRows([{ asset: "A", valueUsd: "1", sharePct: "10" }, { asset: "B", valueUsd: "9", sharePct: "90" }]);
  assert.deepEqual(unsorted.map((r) => r.asset), ["B", "A"]);
});

// ---- C2 ----

test("C2: recorded changes preserve original terms and votes without a current role, threshold or execution time", () => {
  const card = structuredClone(state<ProposalCard>("c2-agent"));
  const grant = "0.025000001 SOL per week (7 days) from vault 0\nSpenders · " + card.creator +
    "\nRecipients · " + card.multisig + "\nLimit account · " + card.creator + "\nCreation key · " + card.multisig;
  card.proposalKind = "config";
  card.approvals = { approved: 2, rejected: 1, threshold: 6 };
  card.actions = [
    { kind: "config", op: "addSpendingLimit", before: "", after: grant },
    { kind: "config", op: "removeSpendingLimit", before: "", after: card.multisig },
  ];
  card.findings = [{ check: "agent.configProposal", verdict: "review", title: "Agent", inputs: { creatorKind: "unknown" }, sources: [] }];
  card.verdict = "review";
  card.executableAt = STATE_NOW + 90_000;
  for (const status of ["executed", "cancelled", "rejected", "approved", "active"] as const) {
    card.status = status;
    const n = cardView(card, env);
    const full = text(n, "c2-original");
    assert.ok(full.includes("Proposer " + card.creator));
    assert.ok(full.indexOf("1. Add a spending limit") < full.indexOf("2. Remove a spending limit"));
    for (const line of grant.split("\n")) assert.ok(full.includes(line));
    assert.ok(full.endsWith(card.multisig));
    assert.equal(text(n, "c2-open"), "Open in OpenSquadron");
    assert.ok(text(n, "c2-approvals").includes("2 approved, 1 rejected"));
    assert.equal(text(n, "c2-finding-agent.configProposal"), "Proposer role unknown");
    assert.equal(text(n, "c2-status"), { approved: "Approved, now obsolete", active: "Obsolete", executed: "Executed", rejected: "Rejected", cancelled: "Cancelled" }[status]);
    assert.doesNotMatch(textOf(n), /Now:|After:|Agent|Voting|Unlocks|of 6|to sign|more$/);
    assert.equal(findAll(n, x => x.attrs.class?.includes("formation") === true).length, 0);
    assert.equal(findAll(n, x => x.attrs.class?.includes("tag-machine") === true).length, 0);
  }
  // Legacy host data cannot make a projected failure into a historical fact.
  card.status = "approved";
  card.actions = [{ kind: "config", op: "removeSpendingLimit", before: "0 spending limits", after: "This would fail." }];
  card.findings = [
    { check: "proposal.stale", verdict: "review", title: "Obsolete", inputs: { obsoleteConfig: "true" }, sources: [] },
    { check: "agent.configProposal", verdict: "stop", title: "Agent", inputs: { creatorKind: "agent" }, sources: [] },
  ];
  card.flags = [{ code: "AGENT_CONFIG_PROPOSAL", severity: "danger", enforcement: "advisory", evidence: {} }];
  card.verdict = "stop";
  const obsolete = cardView(card, env);
  assert.match(text(obsolete, "c2-actions"), /Original details unavailable/);
  assert.doesNotMatch(textOf(obsolete), /Agent|would fail|0 spending limits|to sign/);
  assert.ok(byTestId(obsolete, "c2-flag-AGENT_CONFIG_PROPOSAL")?.attrs.class?.includes("flag-stop"));
  assert.match(text(obsolete, "c2-verdict"), /^Stop/);
  card.findings.shift();
  const current = cardView(card, env);
  assert.match(text(current, "c2-actions"), /This would fail/);
  assert.match(text(current, "c2-approvals"), /2 of 6Unlocks/);
  assert.match(text(current, "c2-verdict"), /Agent wants a settings change/);
  assert.match(text(current, "c2-flag-AGENT_CONFIG_PROPOSAL"), /Agent proposes/);
});

// ---- C3 ----

// ---- C4 ----

test("C4: the draft is never submitted on a tap and never carries the code", () => {
  const n = view("c4-review");
  const hold = byTestId(n, "c4-hold")!;
  assert.ok(!("data-click" in hold.attrs) && !("onclick" in hold.attrs));
  assert.equal(hold.attrs["data-action"], "hold");
  assert.ok(!/confirm|code/i.test(JSON.stringify(n)), "no confirm code in the tree");
  const generated = readFileSync(GENERATED_PATH, "utf8");
  assert.ok(!/console\./.test(generated), "the script logs nothing");
  assert.ok(!/addEventListener\(\s*["']click["'][\s\S]{0,400}submit_proposal/.test(generated), "a click never reaches submit_proposal");
});

test("C4: a Stop verdict needs the gate; its hold is the long one", () => {
  const n = view("c4-stop");
  const hold = byTestId(n, "c4-hold")!;
  assert.equal(text(n, "c4-hold-label"), "Submit proposal anyway");
  assert.equal(hold.attrs.disabled, "disabled");
  assert.equal(hold.attrs["data-long"], "1");
  assert.match(textOf(byTestId(n, "c4-ack")!.children.length ? n : n), /I read the warning above/);
  const acked = view("c4-stop-ack");
  assert.equal(byTestId(acked, "c4-hold")!.attrs.disabled, undefined);
  assert.equal(byTestId(acked, "c4-ack")!.attrs.checked, "checked");
  assert.equal(text(n, "c4-verdict"), "Stop1.9% under market");
});

test("C4: contradicted, wallet and expired drafts offer no hold", () => {
  const contradicted = view("c4-contradicted");
  assert.equal(byTestId(contradicted, "c4-hold"), undefined);
  assert.equal(text(contradicted, "c4-nothing"), "Simulation disagrees. Nothing to submit.");
  assert.equal(text(contradicted, "c4-sim-tag"), "Contradicted");
  const wallet = view("c4-wallet");
  assert.equal(byTestId(wallet, "c4-hold"), undefined);
  assert.equal(text(wallet, "c4-wallet-link"), "Open in OpenSquadron to propose");
  assert.match(byTestId(wallet, "c4-wallet-link")!.attrs.href!, /\/draft#d=/);
  const expired = view("c4-expired");
  assert.equal(byTestId(expired, "c4-hold"), undefined);
  assert.equal(text(expired, "c4-expiry"), "Draft expired");
  assert.equal(text(expired, "c4-redraft"), "Draft again");
  const d = state<DraftCard>("c4-review");
  assert.equal(submitMode(d, env), "hold");
  assert.equal(submitMode({ ...d, submitWith: "wallet" }, env), "wallet");
  assert.equal(submitMode({ ...d, expiresAt: STATE_NOW }, env), "expired");
  assert.deepEqual(draftExpiry(d, env), { over: false, text: "Expires in 4:32" });
  assert.equal(simulationTag({ simulation: undefined }).text, "Not simulated");
  assert.equal(simulationTag({ simulation: { scope: "execute", verdict: "confirmed", diffs: [] } }).text, "Not simulated");
  assert.equal(holdLabel(d, DRAFT_IDLE), "Submit proposal");
  assert.equal(text(view("c4-pass"), "c4-verdict"), "Pass0.2% from market");
  assert.equal(text(view("c4-pass"), "c4-title"), "Open a short SOL-PERP position on Jupiter");
});

// ---- safety ----

test("links open only https, or http on this machine", () => {
  assert.equal(safeHref("https://opensquadron.pages.dev/s/x"), "https://opensquadron.pages.dev/s/x");
  assert.equal(safeHref("http://localhost:5173/s/x"), "http://localhost:5173/s/x");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "http://evil.example/", "//evil.example", "file:///etc/passwd", "", undefined, "not a url"]) assert.equal(safeHref(bad), undefined, String(bad));
  const hostile = { ...state<TreasuryCard>("c1-default"), link: "javascript:alert(1)", attribution: { text: "x", url: "javascript:alert(1)" } } as TreasuryCard;
  const n = cardView(hostile, env);
  assert.equal(byTestId(n, "c1-open")!.attrs.href, undefined);
  assert.equal(byTestId(n, "c1-attribution")!.attrs.href, undefined);
});

test("a value from a tool result stays text", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const t = { ...state<TreasuryCard>("c1-default"), name: evil } as TreasuryCard;
  const n = cardView(t, env);
  assert.equal(textOf(byTestId(n, "head-squad")!), evil);
  assert.equal(findAll(n, (x) => x.tag === "img").length, 0);
  const p = { ...state<ProposalCard>("c2-stop"), findings: [{ check: "x", verdict: "stop" as const, title: evil, inputs: {}, sources: [] }] } as ProposalCard;
  assert.equal(findAll(cardView(p, env), (x) => x.tag === "img").length, 0);
});

test("restored state keeps only what a card may restore; the result of a submit is read in either shape", () => {
  assert.deepEqual(restoreUi(undefined), DRAFT_IDLE);
  assert.equal(restoreUi({ phase: "submitting" }).phase, "idle");
  assert.equal(restoreUi({ phase: "done", result: { link: "https://x.example/p/1", index: "1" } }).result?.index, "1");
  assert.equal(restoreUi({ phase: "nonsense" as never, hold: 7 }).hold, 1);
  assert.equal(restoreUi({ reason: "x".repeat(500) }).reason?.length, 120);
  assert.deepEqual(readSubmitResult({ structuredContent: { outcome: "proposed", link: "https://a.example", index: "11" } }), { outcome: "proposed", link: "https://a.example", index: "11", reason: undefined, error: false });
  assert.equal(readSubmitResult({ result: JSON.stringify({ outcome: "openInApp", link: "https://a.example" }) }).outcome, "openInApp");
  assert.equal(readSubmitResult({ isError: true }).error, true);
  assert.equal(readSubmitResult(null).error, true);
  assert.equal(readSubmitResult({ outcome: "proposed", link: "https://a.example", index: "2" }).index, "2");
});

test("expired wallet drafts and fallback links are removed without changing confirmed results", () => {
  const wallet = state<DraftCard>("c4-wallet");
  const late = { ...env, now: wallet.expiresAt };
  assert.equal(submitMode(wallet, late), "expired");
  for (const card of [wallet, { ...wallet, submitWith: "agent" as const }]) {
    const rendered = cardView(card, late, { ...DRAFT_IDLE, walletLink: wallet.link });
    assert.equal(text(rendered, "c4-expiry"), "Draft expired");
    assert.equal(byTestId(rendered, "c4-hold"), undefined);
    assert.equal(byTestId(rendered, "c4-wallet-link"), undefined);
  }
  assert.equal(text(cardView(wallet, env), "c4-expiry"), "Expires in 4:32");
  assert.equal(safeHref("https://login@api.example.org/"), undefined);
});

test("C4 distinguishes an intended wallet recipient from an SPL token account and uncertain historical keys", () => {
  const wallet = state<DraftCard>("c4-wallet");
  const first = wallet.actions[0];
  assert.ok(first?.kind === "transfer" && wallet.request.tool === "draft_transfer");
  const args = { ...wallet.request.args, amount: first.amount };
  const inputs = { mint: args.mint, to: args.to, amount: args.amount };
  const findings = [
    { check: "wallet.review", inputs: {}, sources: [], title: "Review in OpenSquadron", verdict: "review" as const },
    { check: "transfer.recipient", inputs, sources: [], title: "Verify the recipient", verdict: "review" as const },
  ];
  const draft: DraftCard = { ...wallet, request: { tool: "draft_transfer", args }, simulation: undefined, findings };
  for (const memo of [undefined, "Invoice 701"]) {
    const actions = memo ? [first, { kind: "memo" as const, detail: memo }] : [first];
    const card = cardView({ ...draft, request: { tool: "draft_transfer", args: { ...args, memo } }, actions }, env);
    const body = text(card, "c4-actions");
    assert.ok(body.includes("From vault " + first.from) && body.includes("Requested recipient " + first.to));
    assert.ok(body.includes("Mint " + first.asset.mint) && body.includes("Use a wallet or vault address"));
    assert.doesNotMatch(body, /token account/);
    assert.equal(byTestId(card, "c4-hold"), undefined);
  }

  // Decode a real TransferChecked instruction. It carries the token addresses, distinct from the intended owner.
  const from = "4zz7B3AhfCsejj53f77Muq3BHQ9dUcGW7fyfWTB6iiXg";
  const to = "C4PRXFV6Gf5mytVZb6RoeLsG8CjcFWzR2EJ3dvwPTUJH";
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(5_000_000n, 1);
  data[9] = 6;
  const { actions } = decodeInstruction({
    programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    keys: [from, args.mint, to, first.from].map((pubkey, i) => ({ pubkey, isSigner: i === 3, isWritable: i === 0 || i === 2 })),
    dataB64: data.toString("base64"),
  });
  const decoded = actions[0];
  assert.ok(decoded?.kind === "transfer" && decoded.from === from && decoded.to === to && decoded.to !== first.to);
  const withMemo = [...actions, { kind: "memo" as const, detail: "Invoice 701" }];
  const simulation = { scope: "innerAsVault" as const, verdict: "confirmed" as const, diffs: [
    { account: from, asset: first.asset, before: "5000000", after: "0" },
    { account: to, asset: first.asset, before: "0", after: "5000000" },
  ] };
  for (const body of [
    text(cardView({ ...state<ProposalCard>("c2-review"), actions: withMemo }, env), "c2-actions"),
    text(cardView({ ...draft, actions: withMemo, simulation }, env), "c4-actions"),
  ]) {
    assert.ok(body.includes("From token account " + from) && body.includes("To token account " + to));
    assert.doesNotMatch(body, /Requested recipient/);
  }

  for (const card of [
    wallet, { ...draft, findings: [] }, { ...draft, vaultIndex: 1 },
    { ...draft, actions: [{ ...first, to }] }, { ...draft, actions: [{ ...first, amount: "5.01" }] },
    { ...draft, actions: withMemo }, { ...draft, actions: withMemo, simulation: { ...simulation, diffs: simulation.diffs.slice(1) } },
    { ...draft, actions: withMemo, simulation: { ...simulation, verdict: "unconfirmed" as const } },
    { ...draft, actions: withMemo, simulation: { ...simulation, error: "Missing data" } },
    { ...draft, actions: [first, decoded] },
  ]) {
    const view = cardView(card, env);
    assert.doesNotMatch(text(view, "c4-title") + text(view, "c4-actions"), /token account|Requested recipient|From vault/);
    assert.match(text(view, "c4-actions"), /To address/);
  }
});

test("C4 retains exact explicit swap limits, including zero, and only reports a recorded default", () => {
  const draft = state<DraftCard>("c4-stop");
  assert.ok(draft.request.tool === "draft_swap");
  const { args } = draft.request;
  const quote = { check: "swap.quote", inputs: { maxSlippageBps: "50" }, title: "Check the minimum", sources: [], verdict: "review" as const };
  for (const actions of [[], draft.actions]) {
    for (const [maxSlippageBps, label] of [[0, "0.00%"], [1, "0.01%"], [40, "0.40%"], [45, "0.45%"], [50, "0.50%"],
      [150, "1.50%"], [199, "1.99%"], [200, "2.00%"], [undefined, "0.50% (default)"]] as const) {
      const request = { tool: "draft_swap" as const, args: { ...args, maxSlippageBps } };
      const findings = [{ ...quote, inputs: { maxSlippageBps: String(maxSlippageBps ?? 50) } }];
      assert.equal(text(cardView({ ...draft, request, actions, findings }, env), "c4-slippage"), "Max slippage " + label);
    }
    for (const findings of [[], [quote, quote], [{ ...quote, inputs: { maxSlippageBps: "5.5" } }]]) {
      assert.equal(text(cardView({ ...draft, actions, findings }, env), "c4-slippage"), "Slippage not recorded");
    }
  }
  assert.equal(byTestId(view("c4-wallet"), "c4-slippage"), undefined);
  assert.equal(byTestId(view("c4-pass"), "c4-slippage"), undefined);
});

test("C2 and C4 show all amounts, token destinations, rent and exact totals beyond six decoded lines", () => {
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const from = "4zz7B3AhfCsejj53f77Muq3BHQ9dUcGW7fyfWTB6iiXg";
  const destinations = [
    "C4PRXFV6Gf5mytVZb6RoeLsG8CjcFWzR2EJ3dvwPTUJH", "9wfv1KVULuUNFbxtqj5RgFsHpMN13QoMdKuo7D7xczVd",
    "8tbJ1K6tcFvB2cwZvGwNRSG9BYxUw8to8aJBSqB8sdjr", "ABzDmtLqwfEHNtDQxdgToUc8yVwF2G3xTcsLva1EJne5",
  ];
  const amounts = ["1", "2.500000", "3.00", "4.000001"];
  const setup = { kind: "token.account.create" as const, detail: "Owner unknown" };
  const payments = destinations.map((to, i) => ({ kind: "transfer" as const, to, from, amount: amounts[i]!, asset: { mint, symbol: "False", decimals: 6 } }));
  const actions: DecodedAction[] = [{ kind: "memo", detail: "Just one payment" }, ...payments.flatMap(p => [setup, p])];
  const draft = state<DraftCard>("c4-review");
  const uncertain = cardView({ ...draft, actions }, env);
  assert.equal(text(uncertain, "c4-title"), "4 transfers to 4 addresses");
  assert.equal(text(uncertain, "c4-actions-total"), "Transfer total10.500001" + NBSP + "USDC");
  for (const to of destinations) assert.ok(text(uncertain, "c4-actions").includes("To address " + to));
  const diffs = [from, ...destinations].map((account, i) => ({ account, asset: payments[0]!.asset,
    before: i ? "0" : "10500001", after: i ? ["1000000", "2500000", "3000000", "4000001"][i - 1]! : "0" }));
  for (const card of [state<ProposalCard>("c2-review"), { ...draft, simulation: { ...draft.simulation!, diffs } }]) {
    const prefix = card.kind === "proposal" ? "c2" : "c4";
    const view = cardView({ ...card, actions }, env);
    assert.equal(text(view, prefix + "-title"), "4 transfers to 4 token accounts");
    assert.equal(text(view, prefix + "-actions-total"), "Transfer total10.500001" + NBSP + "USDC");
    const body = text(view, prefix + "-actions");
    assert.match(body, /rent/);
    assert.doesNotMatch(body, /False|more$/);
    const rows = findAll(view, node => node.tag === "details" && node.attrs.class === "payment");
    assert.equal(rows.length, payments.length);
    for (const [i, row] of rows.entries()) {
      assert.ok(textOf(row.children[0]!).includes(amounts[i]! + NBSP + "USDC"));
      assert.ok(textOf(row).includes("To token account " + destinations[i]));
      assert.ok(textOf(row).includes("From token account " + from));
      assert.ok(textOf(row).includes("Mint " + mint));
    }
  }
  assert.match(text(cardView({ ...state<ProposalCard>("c2-review"), actions: [payments[0]!] }, env), "c2-actions"), /To token account/);
});

test("C2 keeps repeated transfers distinct and does not total unrelated instructions or mismatched amounts", () => {
  const source = state<ProposalCard>("c2-review");
  const from = source.creator;
  const to = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
  const a = { kind: "transfer" as const, from, to, amount: "0.000000001", asset: { mint: "SOL", symbol: "Sham", decimals: 9 } };
  const b = { ...a, amount: "2.001" };
  const pair = cardView({ ...source, actions: [a, b] }, env);
  assert.equal(text(pair, "c2-title"), "2 transfers to 1 address");
  assert.match(text(pair, "c2-actions"), /appears more than once/);
  assert.equal(text(pair, "c2-actions-total"), "Transfer total2.001000001" + NBSP + "SOL");
  for (const other of [{ ...b, from: to }, { ...b, asset: { mint: to, symbol: "Sham", decimals: 6 } },
    { ...b, amount: "0.0000000001" }, { ...b, asset: { ...b.asset, decimals: 6 } }]) {
    const mixed = cardView({ ...source, actions: [a, other] }, env);
    assert.equal(byTestId(mixed, "c2-actions-total"), undefined);
    assert.doesNotMatch(text(mixed, "c2-actions"), /Sham/);
    for (const amount of [a.amount, other.amount]) assert.ok(text(mixed, "c2-actions").includes(amount));
  }
  const extra = cardView({ ...source, actions: [a, b, { kind: "config", op: "changeThreshold", before: "2", after: "1" }] }, env);
  assert.equal(text(extra, "c2-title"), "2 transfers to 1 address and 1 other action");
  assert.match(text(extra, "c2-actions"), /how many approvals are needed/);
  assert.equal(byTestId(extra, "c2-actions-total"), undefined);
  const fake = { ...a, asset: { mint: to, decimals: 6, symbol: "USDC" }, amount: "2.000001" };
  const single = cardView({ ...source, actions: [fake] }, env);
  assert.ok(text(single, "c2-actions").includes("Mint " + to));
  assert.doesNotMatch(text(single, "c2-title") + text(single, "c2-actions") + describeAction(fake, WORDING).title, /USDC/);
  assert.equal(shortenKeys("0." + "1".repeat(40)), "0." + "1".repeat(40));
});
