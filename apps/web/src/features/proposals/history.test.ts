import assert from "node:assert/strict";
import { test } from "node:test";
import { combineHistory, historyPage } from "../../data/api/windows.ts";
import { CLEAR, matchesFilters } from "./inbox.ts";
import { changedDecision, countLabel, partialTab } from "./history.ts";
import { dockState, inTab } from "./model.ts";
import { historyData, historyProvider } from "./tests/historyFixture.ts";
import { KEYS, PINNED_NOW } from "./tests/support.ts";

const me = { key: KEYS.controller, canSign: true };

test("history counts distinguish loaded matches, current decisions, and retained rows after an error", () => {
  assert.equal(countLabel(0, true), "…");
  assert.equal(countLabel(7, true), "7+");
  assert.equal(countLabel(0, false), "0");
  for (const tab of ["active", "needs", "history"] as const) {
    assert.equal(partialTab(tab, true, false, false), true);
    assert.equal(partialTab(tab, true, true, false), tab !== "needs");
    assert.equal(partialTab(tab, false, true, false), false);
    assert.equal(partialTab(tab, false, true, true), true);
  }
});

test("an empty window still advances, an open row stays unique, blocked stale approvals remain distinguishable", async () => {
  const { snapshot } = historyData();
  const provider = historyProvider({ checked: true });
  const signal = new AbortController().signal;
  const page = (before: string | null) => historyPage(provider, snapshot.multisig, before, signal);
  const first = await page(null), sparse = await page(first.before), last = await page(sparse.before);
  assert.equal(first.rows.length, 53);
  assert.deepEqual([sparse.rows.length, sparse.before, last.before], [0, "51", null]);
  const rows = combineHistory([first, sparse, last]);
  assert.equal(rows.length, 56);
  const open = rows.filter(p => inTab("active", p, snapshot, me, PINNED_NOW));
  const due = rows.filter(p => inTab("needs", p, snapshot, me, PINNED_NOW));
  const filtered = (stage: "blocked" | "ready" | "vote") =>
    open.filter(p => matchesFilters(p, snapshot, me, PINNED_NOW, { ...CLEAR, stage })).map(p => p.index);
  assert.deepEqual(open.map(p => p.index), ["6", "5", "4", "3", "2"]);
  assert.deepEqual(due.map(p => p.index), ["6", "5"]);
  assert.deepEqual(filtered("vote"), ["6"]);
  assert.deepEqual(filtered("ready"), ["5"]);
  assert.deepEqual(filtered("blocked"), ["4", "3", "2"]);
  assert.deepEqual(open.map(p => dockState(p, snapshot, me, PINNED_NOW).kind), ["vote", "ready", "none", "execFailed", "none"]);
  const stale = { ...open[0]!, stale: true };
  assert.equal(inTab("needs", stale, snapshot, me, PINNED_NOW), false);
  assert.equal(dockState(stale, snapshot, me, PINNED_NOW).kind, "none");
});

test("detail requests outside the list remain independent while contradictory decisions stop stale controls", () => {
  const { proposals } = historyData();
  const detail = proposals.find(p => p.index === "6")!;
  assert.equal(changedDecision(undefined, detail), false);
  assert.equal(changedDecision(proposals[0], detail), false);
  assert.equal(changedDecision(structuredClone(detail), detail), false);
  for (const row of [
    { ...detail, approved: [KEYS.controller] }, { ...detail, cancelled: [KEYS.controller] },
    { ...detail, stale: true }, { ...detail, status: "executed" as const },
    { ...detail, read: { ...detail.read, match: false } }, { ...detail, threshold: detail.threshold + 1 },
  ]) assert.equal(changedDecision(row, detail), true);
});

for (const size of [999, 1000, 1001]) test(`browsing ${size} rows retains the oldest decision and exact large identifiers`, () => {
  const { proposals, snapshot } = historyData();
  const base = 9_007_199_254_740_992n;
  const open = proposals.find(p => p.index === "6")!;
  const rows = Array.from({ length: size }, (_, i) => ({
    ...(i === size - 1 ? open : proposals[0]!), index: String(base + BigInt(size - i)),
  }));
  const pages = Array.from({ length: Math.ceil(size / 50) }, (_, i) => {
    const part = rows.slice(i * 50, i * 50 + 50);
    return { rows: part, checkedOpen: false, requestedAt: PINNED_NOW,
      before: (i + 1) * 50 >= size ? null : part.at(-1)!.index };
  });
  const all = combineHistory(pages);
  assert.equal(all.length, size);
  assert.deepEqual(all.filter(p => inTab("needs", p, snapshot, me, PINNED_NOW)).map(p => p.index), ["9007199254740993"]);
});
