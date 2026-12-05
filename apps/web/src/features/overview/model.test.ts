import { test } from "node:test";
import assert from "node:assert/strict";
import { EndpointBehindError } from "@opensquadron/solana";
import { LiveDataError } from "../../data/live/index.ts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { allocation, classifyOverviewReads, hero, metrics, needs, positionRows, reserveAssets, vaultRows, kindWord, amountOf, checksOf, STRIPS_PHONE, STRIPS_DESKTOP } from "./model.ts";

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
  const h = hero(d.overview, sol, null);
  assert.equal(h.navUsd, "16587.429");
  assert.deepEqual(h.allocation.map((a) => [a.label, a.share, a.pattern]), [
    ["USDC", "94.2%", "solid"],
    ["SOL", "5.8%", "hatch"],
  ]);
  assert.equal(h.solPrice, "SOL $138.20");
  assert.equal(h.day, null, "no day change in the read, so none is shown");
});

test("hero: day change carries its sign and a true minus", () => {
  const { d, sol } = data();
  const h = hero({ ...d.overview, dayChangeUsd: "-0.47", dayChangePct: "-0.15" }, sol, null);
  assert.deepEqual(h.day, { dir: -1, pct: "−0.15%", usd: "−$0.47 today" });
  const up = hero({ ...d.overview, dayChangeUsd: "12.5", dayChangePct: "0.4" }, sol, null);
  assert.deepEqual(up.day, { dir: 1, pct: "+0.40%", usd: "+$12.50 today" });
});

test("hero: one vault sums its own holdings and shows no day change", () => {
  const { d, sol } = data();
  const h = hero({ ...d.overview, dayChangeUsd: "-0.47", dayChangePct: "-0.15" }, sol, 1);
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
  assert.equal(six.amount, "$241.85");
  assert.deepEqual(six.checks.map((c) => c.text), ["Request simulated", "Fill by keeper"]);
  assert.deepEqual(six.end, { type: "formation", formation: { voters: 3, threshold: 2, approved: 1, rejected: 0, yourTurn: true } });
  assert.equal(six.href, `/s/${d.snapshot.multisig}/proposals/6`);
});

test("needs you: an approved proposal joins once its time lock has passed", () => {
  const { d, now } = data();
  const p5 = d.proposals.find((p) => p.index === "5")!;
  const locked = needs(d.proposals, d.health, d.snapshot, { key: CONTROLLER, canSign: true }, (p5.executableAt ?? 0) - 1_000);
  assert.ok(!locked.strips.some((s) => s.index === "#5"));
  const open = needs(d.proposals, d.health, d.snapshot, { key: CONTROLLER, canSign: true }, (p5.executableAt ?? 0) + 1_000);
  const five = open.strips.find((s) => s.index === "#5")!;
  assert.equal(five.state, "ready");
  assert.equal(five.kind, "Swap");
  assert.equal(five.amount, `1,000.00${NBSP}USDC`);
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
  assert.deepEqual(checksOf(byIndex("7")).map((c) => [c.tone, c.text]), [["stop", "Contradicted"], ["stop", "Unknown program"]]);
  assert.deepEqual(checksOf(byIndex("8")).map((c) => c.text), ["Not simulated"]);
});

test("positions: one row per open position, the settlement chip only while it is not filled", () => {
  const { d } = data();
  assert.deepEqual(positionRows(d.positions).map((r) => [r.venue, r.size, r.notional, r.settlement?.state]), [
    ["Jupiter Perps", `Short 3.50${NBSP}SOL`, "$483.70", undefined],
    ["Jupiter Perps", `Short 0.0025${NBSP}BTC`, "$241.25", "pending"],
    ["Percolator", `Short 0.07${NBSP}SOL`, "$9.67", undefined],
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
