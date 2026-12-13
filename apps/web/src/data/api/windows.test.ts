import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureProvider, createFixtureData, FIXTURE_MULTISIG } from "../fixture/index.ts";
import { combineHistory, historyPage, readRoster, readDecisions } from "./windows.ts";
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
  assert.deepEqual(decisions, all.filter(row => ["draft", "active", "approved"].includes(row.status)));
  await assert.rejects(readDecisions(reader, FIXTURE_MULTISIG, AbortSignal.abort()), { name: "AbortError" });
});
