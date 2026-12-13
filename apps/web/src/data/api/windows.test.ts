import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureProvider, createFixtureData, FIXTURE_MULTISIG } from "../fixture/index.ts";
import { combineHistory, historyPage, ledgerLifetime, readRoster, readDecisions, readVenueAccounts } from "./windows.ts";
import type { DataProvider, DataReadContext } from "./provider.ts";

const signal = new AbortController().signal;
const source = createFixtureProvider();
function intercept(effect: (context: DataReadContext) => void): DataProvider {
  return { read(name, params, ctx) {
    effect(ctx);
    return source.read(name, params, ctx);
  } };
}

test("a nonpaging source keeps its original complete rows", async () => {
  const full = await historyPage(source, FIXTURE_MULTISIG, null, signal);
  assert.equal(full.before, null);
  assert.ok(Number.isSafeInteger(full.requestedAt) && full.requestedAt <= Date.now());
  assert.equal(full.checkedOpen, true);
  assert.deepEqual(full.rows, createFixtureData().proposals);
});

test("page bounds remain exact u64s, strictly decrease and cannot switch squadrons", async () => {
  const big = "18446744073709551615";
  const next = "18446744073709551614";
  const reader = intercept(ctx => ctx.history!.report(next, false));
  assert.equal((await historyPage(reader, FIXTURE_MULTISIG, big, signal)).before, next);
  for (const cursor of ["0", "", "100.1", "01", "18446744073709551616", next]) {
    await assert.rejects(historyPage(reader, FIXTURE_MULTISIG, cursor, signal));
  }
  await assert.rejects(historyPage(source, FIXTURE_MULTISIG, "2", signal), /page changed/);
  const other = createFixtureData();
  other.proposals[0]!.multisig = other.snapshot.members[0]!.key;
  await assert.rejects(historyPage(createFixtureProvider(other), FIXTURE_MULTISIG, null, signal), /page changed/);
});

test("an older slice cannot replace a previously displayed active decision", () => {
  const row = createFixtureData().proposals[0]!;
  const head = { ...row, index: "9007199254740992" };
  const newer = { ...row, index: "9007199254740993" };
  assert.deepEqual(combineHistory([
    { rows: [head, newer], before: newer.index, checkedOpen: true, requestedAt: 111 },
    { rows: [{ ...head, status: "cancelled" }, row], before: null, checkedOpen: false, requestedAt: 222 },
  ]), [newer, head, row]);
});

test("only an opted-in roster can receive separate unavailable keys, and cancellation takes priority", async () => {
  const failed = createFixtureData().snapshot.members[0]!.key;
  const available = await readRoster(intercept(ctx => {
    ctx.unavailableSquadron!(failed);
    ctx.unavailableSquadron!(failed);
  }), signal);
  assert.deepEqual(available.unavailable, [failed]);
  assert.ok(available.rows.length);
  const ctrl = new AbortController();
  await assert.rejects(readRoster(intercept(() => ctrl.abort()), ctrl.signal), { name: "AbortError" });
  await assert.rejects(historyPage(source, FIXTURE_MULTISIG, null, ctrl.signal), { name: "AbortError" });
});

test("strict pending reads have no page or partial coverage and accept older providers", async () => {
  const reader = intercept(ctx => {
    assert.equal(ctx.decisionsOnly, true);
    assert.equal(ctx.history, undefined);
  });
  const all = await source.read("useProposals", { multisig: FIXTURE_MULTISIG }, { signal });
  const decisions = await readDecisions(reader, FIXTURE_MULTISIG, signal);
  assert.deepEqual(decisions, all);
  assert.ok(decisions.some(row => row.status === "executed"));
  await assert.rejects(readDecisions(reader, FIXTURE_MULTISIG, AbortSignal.abort()), { name: "AbortError" });
});

test("an idle venue balance belongs to one position observation and never becomes a spendable holding", async () => {
  const data = createFixtureData();
  const token = data.overview.balances[1]!;
  const idle = { ...token, holder: "phoenix" as const, amount: "50000000", valueUsd: "50" };
  const reader = (active: boolean, repeat = false): DataProvider => {
    const local = createFixtureProvider({ ...data, positions: active
      ? [{ ...data.positions[0]!, venue: "phoenix", owner: idle.owner }] : [] });
    return { read(name, params, context) {
      if (name === "usePositions") {
        context.idleBalances?.([idle]);
        if (repeat) context.idleBalances?.([idle]);
      }
      return local.read(name, params, context);
    } };
  };
  const accounts = await readVenueAccounts(reader(false), FIXTURE_MULTISIG, signal);
  assert.deepEqual(accounts.positions, []);
  assert.deepEqual(accounts.idle, [idle]);
  const tokens = await reader(false).read("useBalances", { multisig: FIXTURE_MULTISIG }, { signal });
  assert.ok(!tokens.some(row => row.valueUsd === "50" && row.holder === "phoenix"));
  await assert.rejects(readVenueAccounts(reader(true), FIXTURE_MULTISIG, signal), /reconciled/);
  await assert.rejects(readVenueAccounts(reader(false, true), FIXTURE_MULTISIG, signal), /Duplicate/);
  assert.deepEqual((await readVenueAccounts(source, FIXTURE_MULTISIG, signal)).idle, []);
});

test("only matching Activity observations share a display window and slow reads use up that window", () => {
  const state = { data: { requestedAt: 1000, scope: "same" }, dataUpdatedAt: 8000 };
  assert.equal(ledgerLifetime(state, "same", 60_000, 22_000), 53_000);
  assert.equal(ledgerLifetime(state, "same", 600_000, 12_000), 53_000);
  assert.equal(ledgerLifetime(state, "same", 15_000, 10_000), 8_000);
  assert.equal(ledgerLifetime(state, "newer-head", 60_000, 10_000), 0);
  assert.equal(ledgerLifetime({ dataUpdatedAt: 8000 }, "same", 60_000, 10_000), 0);
  assert.equal(ledgerLifetime(state, "same", 60_000, 7999), 0);
  for (const dataUpdatedAt of [999, 61_000, 92_000, NaN]) {
    assert.equal(ledgerLifetime({ ...state, dataUpdatedAt }, "same", 60_000, 100_000), 0);
  }
});
