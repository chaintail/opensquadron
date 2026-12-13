import { test } from "node:test";
import assert from "node:assert/strict";
import { EndpointBehindError } from "@opensquadron/solana";
import { LiveDataError } from "../../data/live/index.ts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { comparePrice } from "../../data/market/prices.ts";
import { allocation, classifyOverviewReads, comparisonInputs, exposurePrice, hero, metrics, needs, positionRows, reserveAssets, vaultRows, kindWord, amountOf, blockedReasons, checksOf, links, STRIPS_PHONE, STRIPS_DESKTOP } from "./model.ts";

const NBSP = " ";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";

function data() {
  const d = createFixtureData();
  const now = d.overview.observedAt + 4_000;
  const sol = d.prices.SOL!;
  return { d, now, sol };
}

test("hero: NAV, allocation by asset largest first, shares to one place", () => {
  const { d, sol } = data();
  const h = hero(d.overview, null);
  assert.equal(h.navUsd, "16587.429");
  assert.deepEqual(h.allocation.map((a) => [a.label, a.share, a.pattern]), [
    ["USDC", "94.2%", "solid"],
    ["SOL", "5.8%", "hatch"],
  ]);
  assert.deepEqual(h.readings, [sol]);
  assert.equal(h.venueUsd, "390.029");
  assert.equal(h.day, null, "no day change in the read, so none is shown");
});

test("hero: day change carries its sign and a true minus", () => {
  const { d, sol } = data();
  const h = hero({ ...d.overview, dayChangeUsd: "-0.47", dayChangePct: "-0.15" }, null);
  assert.deepEqual(h.day, { dir: -1, pct: "−0.15%", usd: "−$0.47 today" });
  const up = hero({ ...d.overview, dayChangeUsd: "12.5", dayChangePct: "0.4" }, null);
  assert.deepEqual(up.day, { dir: 1, pct: "+0.40%", usd: "+$12.50 today" });
});

test("hero: one vault sums its own holdings and shows no day change", () => {
  const { d, sol } = data();
  const h = hero({ ...d.overview, dayChangeUsd: "-0.47", dayChangePct: "-0.15" }, 1);
  assert.equal(h.navUsd, "3004.979");
  assert.equal(h.day, null);
  assert.deepEqual(vaultRows(d.overview).map((v) => [v.label, v.valueUsd]), [["Vault 0", "13582.45"], ["Vault 1", "3004.979"]]);
});

test("allocation leaves out holdings without a value", () => {
  const { d } = data();
  const b = d.overview.balances.map((x, i) => (i === 0 ? { ...x, valueUsd: undefined } : x));
  assert.deepEqual(allocation(b).map((a) => a.share), ["100.0%"]);
});

test("metrics: reserves name the assets that make them up", () => {
  const { d, sol } = data();
  assert.deepEqual(reserveAssets(d.overview.balances, d.overview.liquidReservesUsd), ["USDC"]);
  const m = metrics(d.overview, d.snapshot, sol, d.snapshot.multisig);
  assert.deepEqual(m.reserves, { value: "$15,230.00", exact: "15230", caption: "USDC in vaults" });
  assert.deepEqual(m.netSol, { value: `3.4300${NBSP}SOL`, exact: "474.026", caption: "2.9% of NAV" });
  assert.deepEqual(m.threshold, { value: "2 of 3", caption: `10${NBSP}min wait after approval` });
});

test("metrics: runway without a monthly spend asks for one", () => {
  const { d, sol } = data();
  const m = metrics(d.overview, d.snapshot, sol, d.snapshot.multisig);
  assert.equal(m.runway.value, "Set spend");
  assert.equal(m.runway.caption, "Add a monthly spend in Risk");
  assert.equal(m.runway.href, `/s/${d.snapshot.multisig}/risk`);
  const set = metrics({ ...d.overview, monthlySpendUsd: "2000", runwayMonths: "7.615" }, d.snapshot, sol, d.snapshot.multisig);
  assert.deepEqual(set.runway, { value: `7.6${NBSP}months`, exact: "7.615", caption: "at $2,000.00 a month" });
  const whole = metrics({ ...d.overview, monthlySpendUsd: "40", runwayMonths: "8" }, d.snapshot, sol, d.snapshot.multisig);
  assert.equal(whole.runway.value, `8.0${NBSP}months`);
});

test("needs you: votes still open for your key, flagged first by edge, newest first", () => {
  const { d, now } = data();
  const n = needs(d.proposals, d.health, d.snapshot, { key: CONTROLLER, canSign: true }, now);
  assert.equal(n.mode, "you");
  assert.deepEqual(n.strips.map((s) => [s.index, s.state]), [["#7", "flagged"], ["#6", "you"]]);
  assert.equal(n.proposalCount, 2);
  const six = n.strips[1]!;
  assert.equal(six.kind, "Close");
  assert.equal(six.agent, "Treasury agent");
  assert.equal(six.title, "Close a short SOL-PERP position on Jupiter");
  assert.equal(six.amount, "$241.85 notional");
  assert.deepEqual(six.checks.map((c) => c.text), ["Request simulated", "Fill by keeper"]);
  assert.deepEqual(six.end, { type: "formation", formation: { voters: 3, threshold: 2, approved: 1, rejected: 0, yourTurn: true } });
  assert.equal(six.href, `/s/${d.snapshot.multisig}/proposals/6`);
});

test("needs you: an approved proposal joins once its time lock has passed", () => {
  const { d, now } = data();
  const p5 = d.proposals.find((p) => p.index === "5")!;
  const locked = needs(d.proposals, d.health, d.snapshot, { key: CONTROLLER, canSign: true }, (p5.executableAt ?? 0) - 1_000);
  assert.ok(!locked.strips.some((s) => s.index === "#5"));
  const at = p5.executableAt!;
  const pending = needs([p5], [], d.snapshot, { key: CONTROLLER, canSign: true }, at);
  assert.equal(pending.actionableCount, 0);
  assert.equal(pending.strips[0]?.action, "Review");
  assert.deepEqual(pending.strips[0]?.end, { type: "text", tone: "review", text: "Check unlock" });
  delete p5.executeCheck; // The refreshed read no longer reports the lock.
  assert.equal(needs([p5], [], d.snapshot, { key: CONTROLLER, canSign: true }, at - 1).strips.length, 0);
  const open = needs(d.proposals, d.health, d.snapshot, { key: CONTROLLER, canSign: true }, at);
  assert.equal(open.actionableCount, 3);
  const five = open.strips.find((s) => s.index === "#5")!;
  assert.equal(five.state, "ready");
  assert.equal(five.kind, "Swap");
  assert.equal(five.amount, undefined, "the swap already names the amount");
  assert.equal(five.action, "Review to execute");
  assert.equal(now > 0, true);
});

test("needs you: a key that already voted has nothing; health flags at stop join", () => {
  const { d, now } = data();
  const n = needs(d.proposals, d.health, d.snapshot, { key: DIRECTOR, canSign: true }, now);
  assert.deepEqual(n.strips.map((s) => s.index), ["#6"]);
  const flag = { check: "H4", verdict: "stop" as const, title: "One key can approve alone", code: "HEALTH" as const, inputs: {}, sources: [] };
  const withFlag = needs(d.proposals, [...d.health, flag], d.snapshot, { key: DIRECTOR, canSign: true }, now);
  assert.deepEqual(withFlag.strips.map((s) => [s.kind, s.title, s.state]), [["Health", "One key can approve alone", "flagged"], ["Close", "Close a short SOL-PERP position on Jupiter", "you"]]);
  assert.equal(withFlag.proposalCount, 1);
});

test("needs you: no wallet, or a key that cannot vote, lists open proposals with no you edge", () => {
  const { d, now } = data();
  for (const viewer of [{ key: null, canSign: false }, { key: CONTROLLER, canSign: false }, { key: AGENT, canSign: true }]) {
    const n = needs(d.proposals, d.health, d.snapshot, viewer, now);
    assert.equal(n.mode, "watch");
    assert.deepEqual(n.strips.map((s) => s.index), ["#7", "#6", "#5"]);
    assert.ok(n.strips.every((s) => s.state !== "you"));
    assert.ok(n.strips.every((s) => s.end?.type !== "formation" || s.end.formation.yourTurn === false));
  }
});

test("strip words follow the S09 kinds and the fixed chip texts", () => {
  const { d } = data();
  const byIndex = (i: string) => d.proposals.find((p) => p.index === i)!;
  assert.equal(kindWord(byIndex("1")), "Settings change");
  assert.equal(kindWord(byIndex("2")), "Send");
  assert.equal(kindWord(byIndex("4")), "Hedge");
  assert.equal(kindWord(byIndex("7")), "Unknown");
  assert.equal(amountOf(byIndex("2")), `12.5000${NBSP}SOL`);
  assert.deepEqual(checksOf(byIndex("7")).map((c) => [c.tone, c.text]), [["stop", "Vault ownership changes"], ["stop", "Unknown program"], ["stop", "Contradicted"]]);
  assert.deepEqual(checksOf(byIndex("8")).map((c) => c.text), ["Not simulated"]);
});

test("overview shows the full payment, repeated accounts and no partial totals", () => {
  const { d, now } = data();
  const six = d.proposals.find((p) => p.index === "6")!;
  const payment = d.proposals.find((p) => p.index === "2")!.actions.find(a => a.kind === "transfer")!;
  const first = { ...payment, amount: "0.000000001" };
  const row = (second: typeof payment) => needs([{ ...six, actions: [first, second] }], [],
    d.snapshot, { key: CONTROLLER, canSign: true }, now).strips[0]!;
  const distinct = row({ ...payment, to: DIRECTOR, amount: "2" });
  assert.equal(distinct.title, "Send to 2 addresses");
  assert.equal(distinct.amount, "2.000000001" + NBSP + "SOL");
  const repeat = row(payment);
  assert.equal(repeat.title, "2 transfers to 1 account");
  assert.ok(repeat.checks.some(c => c.text === "Repeated destination" && c.tone === "review"));
  const mixed = row({ ...payment, asset: { ...payment.asset, mint: DIRECTOR } });
  assert.equal(mixed.amount, undefined);
});

test("positions: one row per open position, the settlement chip only while it is not filled", () => {
  const { d } = data();
  assert.deepEqual(positionRows(d.positions).map((r) => [r.venue, r.size, r.settlement?.state]), [
    ["Jupiter Perps", `Short 3.50${NBSP}SOL`, undefined],
    ["Jupiter Perps", `Short 0.0025${NBSP}BTC`, "pending"],
    ["Percolator", `Short 0.07${NBSP}SOL`, undefined],
  ]);
});

test("strip counts follow the spec", () => {
  assert.equal(STRIPS_DESKTOP, 4);
  assert.equal(STRIPS_PHONE, 3);
});

test("FIX-SLOT: classifyOverviewReads keeps checking/stale state with autoRecheck on EndpointBehindError, never could-not-read or empty", () => {
  const behind = new EndpointBehindError({
    endpoint: "https://solana-rpc.publicnode.com/",
    minContextSlot: 500,
    observedSlot: 497,
    slotsBehind: 3,
    attempts: 4,
    elapsedMs: 6_800,
  });

  const initialBehind = classifyOverviewReads({
    overview: { hasData: false, isError: true, error: behind },
    proposals: { hasData: false, isError: true, error: behind },
    health: { hasData: false, isError: false, error: null },
    positions: { hasData: false, isPending: false, isError: true, error: behind },
    pendingCreated: false,
  });
  assert.equal(initialBehind.overviewError, false);
  assert.equal(initialBehind.proposalsError, false);
  assert.equal(initialBehind.needsLoading, true);
  assert.equal(initialBehind.positionsLoading, true);
  assert.equal(initialBehind.autoRecheck, true);

  const staleBehind = classifyOverviewReads({
    overview: { hasData: true, isError: true, error: behind },
    proposals: { hasData: true, isError: true, error: behind },
    health: { hasData: true, isError: false, error: null },
    positions: { hasData: true, isPending: false, isError: false, error: null },
    pendingCreated: false,
  });
  assert.equal(staleBehind.overviewError, false);
  assert.equal(staleBehind.proposalsError, false);
  assert.equal(staleBehind.autoRecheck, true);

  const pendingNew = classifyOverviewReads({
    overview: { hasData: false, isError: true, error: new Error("Account not found: x") },
    proposals: { hasData: false, isError: true, error: new Error("Account not found: x") },
    health: { hasData: false, isError: false, error: null },
    positions: { hasData: false, isPending: false, isError: false, error: null },
    pendingCreated: true,
  });
  assert.equal(pendingNew.overviewError, false);
  assert.equal(pendingNew.autoRecheck, true);

  const realMismatch = classifyOverviewReads({
    overview: { hasData: false, isError: true, error: new LiveDataError("ENDPOINT_MISMATCH", "Stop") },
    proposals: { hasData: false, isError: false, error: null },
    health: { hasData: false, isError: false, error: null },
    positions: { hasData: false, isPending: false, isError: false, error: null },
    pendingCreated: true,
  });
  assert.equal(realMismatch.overviewError, true);
  assert.equal(realMismatch.autoRecheck, false);
});

test("one age per valuation source uses the oldest observation and any stale flag", () => {
  const { d } = data();
  const [a, b, c] = d.overview.balances;
  const rows = [
    { ...a!, price: { ...a!.price!, sourceAt: 10 } },
    { ...b!, price: { ...b!.price!, sourceAt: 20, stale: true } },
    { ...c!, price: { ...c!.price!, source: "jupiter" as const } },
  ];
  const result = hero({ ...d.overview, balances: rows }, null);
  assert.deepEqual(result.readings.map((r) => [r.source, r.stale]), [["pyth", true], ["jupiter", false]]);
  assert.equal(result.readings[0]?.sourceAt, 10);
});

test("a later future contributor stays visible until the older observation governs again", () => {
  const { d, now } = data();
  const row = d.overview.balances[0]!;
  const older = { ...row, price: { ...row.price!, observedAt: now - 60_000, sourceAt: now } };
  for (const field of ["sourceAt", "observedAt"] as const) {
    const invalid = { ...row, price: { ...row.price!, [field]: now + 1 } };
    for (const balances of [[older, invalid], [invalid, older]]) {
      const input = { ...d.overview, balances };
      assert.equal(hero(input, null, now).readings[0], invalid.price);
      assert.equal(hero(input, null, now + 1).readings[0], older.price);
    }
  }
});

test("a missing price is distinct from an empty vault, even with a raw amount above Number.MAX_SAFE_INTEGER", () => {
  const { d } = data();
  const [first] = d.overview.balances;
  const unknown = { ...first!, price: undefined, valueUsd: undefined, amount: "18446744073709551615" };
  const ov = { ...d.overview, balances: [unknown], navUsd: "0" };
  const h = hero(ov, 0);
  assert.equal(h.unpriced, 1);
  assert.equal(h.empty, false);
  assert.equal(h.priced, false);
  assert.equal(hero(ov, 1).empty, true);
  assert.equal(hero({ ...ov, balances: [{ ...unknown, amount: "0" }] }, null).empty, true);
  assert.equal(vaultRows(ov)[0]?.unpriced, 1);
});

test("do not infer reserves from an equal dollar value or trust lookalike tickers", () => {
  const { d } = data();
  const b = d.overview.balances[1]!;
  const spoof = { ...b, asset: { ...b.asset, mint: CONTROLLER }, valueUsd: "15230" };
  assert.deepEqual(reserveAssets([spoof], "15230"), []);
  assert.notEqual(allocation([spoof])[0]?.label, "USDC");
  assert.deepEqual(reserveAssets(d.overview.balances, "967.4"), []);
  assert.deepEqual(reserveAssets(d.overview.balances, "1"), []);
});

test("a negative venue value reduces the selected total without drawing a misleading bar", () => {
  const { d } = data();
  const ov = { ...d.overview, balances: d.overview.balances.map((b) => b.holder === "jupiter" ? { ...b, valueUsd: "-4.500000001" } : b) };
  const out = hero(ov, 0);
  assert.equal(out.navUsd, "13192.899999999");
  assert.deepEqual(out.allocation, []);
});

test("local spend on Risk replaces the remote projection, rounded down", () => {
  const { d, sol } = data();
  const ov = { ...d.overview, monthlySpendUsd: "2000", runwayMonths: "7.615" };
  const m = metrics(ov, d.snapshot, sol, d.snapshot.multisig, "2200");
  assert.equal(m.runway.value, `6.9${NBSP}months`);
  assert.equal(m.runway.caption, "at $2,200.00 a month");
  assert.equal(metrics(ov, d.snapshot, sol, d.snapshot.multisig, "0").runway.value, "Set spend");
});

test("the current roster cannot name a past proposer as an agent on a stale settings change", () => {
  const { d, now } = data();
  const approved = d.proposals.find(p => p.index === "5")!;
  const record = {
    ...approved, creator: AGENT, kind: "config" as const, stale: true, vaultIndex: undefined,
    statusAt: now - d.snapshot.timeLockSec * 1000, executableAt: now, executeCheck: undefined,
    actions: [{ kind: "config" as const, op: "changeThreshold" as const, before: "", after: "2 approvals" }],
  };
  for (const viewer of [{ key: CONTROLLER, canSign: true }, { key: null, canSign: false }]) {
    const queue = needs([record], [], d.snapshot, viewer, now);
    const row = queue.strips[0]!;
    assert.equal(row.agent, undefined);
    assert.equal(record.creator, AGENT);
    assert.equal(queue.actionableCount, 0);
    assert.equal(row.state, "flagged");
    assert.equal(row.action, viewer.canSign ? "Review" : undefined);
    assert.equal(row.href, `/s/${d.snapshot.multisig}/proposals/5?tab=active`);
    assert.deepEqual(row.end, { type: "text", text: "Stale settings change", tone: "stop" });
    const current = { ...record, stale: false };
    assert.equal(needs([current], [], d.snapshot, viewer, now).strips[0]?.agent, "Treasury agent");
  }
});

test("blocked reviews stay visible without adding to the number of signatures due", () => {
  const { d, now } = data();
  const p5 = d.proposals.find((p) => p.index === "5")!;
  const proposal = { ...p5, statusAt: now - d.snapshot.timeLockSec * 1000, executableAt: now };
  delete proposal.executeCheck;
  const me = { key: CONTROLLER, canSign: true };
  const active = d.proposals.find((p) => p.index === "6")!;
  for (const p of [
    { ...active, read: { ...active.read, match: false } },
    { ...proposal, read: { ...proposal.read, match: false } },
    { ...proposal, executeCheck: { ...p5.executeCheck!, reason: "programError" as const } },
    { ...proposal, actions: d.proposals.find((p) => p.index === "7")!.actions },
    { ...proposal, statusAt: proposal.statusAt - 1 },
    { ...proposal, stale: true, kind: "config" as const },
    { ...proposal, threshold: proposal.threshold + 1 },
  ]) {
    const queue = needs([p], [], d.snapshot, me, now);
    const strip = queue.strips[0];
    assert.equal(queue.actionableCount, 0);
    assert.equal(strip?.state, "flagged");
    assert.equal(strip?.action, "Review");
    assert.ok(strip?.href.endsWith("?tab=active"));
    assert.equal(strip?.end?.type, "text");
    const watch = needs([p], [], d.snapshot, { key: null, canSign: false }, now);
    assert.equal(watch.strips[0]?.action, undefined);
    assert.equal(watch.strips[0]?.state, "flagged");
  }
  const stale = { ...proposal, stale: true };
  const available = needs([stale], [], d.snapshot, me, now);
  assert.equal(available.actionableCount, 1);
  assert.equal(available.strips[0]?.state, "ready");
  assert.equal(available.strips[0]?.action, "Review to execute");
  assert.ok(available.strips[0]?.checks.some(c => c.text === "Stale"));
  assert.equal(available.strips[0]?.checks.some(c => c.tone === "pass"), false);
  assert.equal(needs([{ ...active, stale: true }], [], d.snapshot, me, now).strips.length, 0);
});

test("the home review uses the verified token label and never trusts a supplied ticker", () => {
  const { d, now } = data();
  const swap = d.proposals.find((p) => p.index === "5")!;
  const action = swap.actions.find(a => a.kind === "swap")!;
  action.buy = { ...action.buy, mint: DIRECTOR, symbol: "FAKE" };
  const row = needs([swap], [], d.snapshot, { key: null, canSign: false }, now).strips[0]!;
  assert.doesNotMatch(row.title, /FAKE/);
  assert.ok(row.checks.some(c => c.text === "Unverified token"));
});

test("links preserve an explicit vault zero, another vault and the all-vault view", () => {
  const { d } = data();
  const m = d.snapshot.multisig;
  assert.equal(links.assets(m, null), `/s/${m}/assets?vault=all`);
  assert.equal(links.assets(m, 0), `/s/${m}/assets?vault=0`);
  assert.equal(links.swap(m, 1), `/s/${m}/swap?vault=1`);
  assert.equal(links.transfer(m, 0), `/s/${m}/send?vault=0`);
  assert.equal(links.transfer(m, null), `/s/${m}/send`);
});

test("the price request is stable across vaults and leaves out empty and unpriced balances", () => {
  const { d } = data();
  const b = d.overview.balances[0]!;
  const held = [...d.overview.balances,
    { ...b, amount: "0", valueUsd: "0", asset: { ...b.asset, mint: CONTROLLER } },
    { ...b, valueUsd: undefined, asset: { ...b.asset, mint: DIRECTOR } }];
  const all = comparisonInputs(held, null);
  const reserve = comparisonInputs(held, 1);
  assert.deepEqual(all.mints, reserve.mints);
  assert.deepEqual(all.assets.map(a => a.symbol), ["USDC", "SOL"]);
  assert.deepEqual(reserve.assets.map(a => a.symbol), ["USDC"]);
  assert.equal(all.mints.length, 2);
  assert.equal(all.observed[all.assets[0]!.mint]?.length, 1);
});

test("show net exposure in dollars if the price behind it is stale or disputed", () => {
  const { d, now, sol } = data();
  const { sol: balance } = comparisonInputs(d.overview.balances, null);
  const current = comparePrice("SOL", { primary: sol }, now);
  const gap = comparePrice("SOL", { primary: sol, observed: [{ ...sol, value: "150", source: "coingecko" }] }, now);
  assert.equal(exposurePrice(balance, current, now)?.value, sol.value);
  assert.equal(exposurePrice(balance, current, now + 60_001), null);
  assert.equal(exposurePrice(balance, gap, now), null);
  assert.equal(metrics(d.overview, d.snapshot, null, d.snapshot.multisig).netSol.value, "$474.03");
});

test("the list distinguishes notional position size from the collateral posted", () => {
  const { d } = data();
  const order = d.proposals.find(p => p.index === "4")!;
  assert.match(amountOf(order)!, /\$483\.70 notional · 250(?:\.0+)?\sUSDC collateral/);
  const position = positionRows(d.positions)[0]!;
  assert.equal(position.notional, "$483.70");
  assert.equal(position.collateral, "$250.00");
});

test("one blocked status keeps every stop visible without displaying an earlier success", () => {
  const { d, now } = data();
  const p = d.proposals.find(p => p.index === "7")!;
  const viewer = { key: null, canSign: false };
  const [blocked] = needs([p], [], d.snapshot, viewer, now).strips;
  assert.ok(blocked);
  assert.equal(blockedReasons(blocked), "Vault ownership changes · Unknown program · Simulation mismatch");
  const [conflict] = needs([{ ...p, read: { ...p.read, match: false } }], [], d.snapshot, viewer, now).strips;
  assert.ok(conflict);
  assert.equal(blockedReasons(conflict), "Endpoints disagree · Vault ownership changes · Unknown program · Simulation mismatch");
  assert.equal(blockedReasons({ ...blocked, checks: [
    { tone: "pass", text: "Simulated as vault" },
    { tone: "stop", text: "Simulation contradicts the proposal" },
    { tone: "stop", text: "Contradicted" },
  ] }), "Simulation mismatch");
  assert.equal(blockedReasons({ ...blocked, end: { type: "text", text: "Approved", tone: "none" } }), undefined);
});
