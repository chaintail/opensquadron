import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData, FIXTURE_OBSERVED_AT } from "../../data/fixture/index.ts";
import { dockState, inTab, isFlagged, kindWord, needsYou, simView, stripAge, stripState, TABS } from "./model.ts";
import type { Tab, Viewer } from "./model.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const NOW = FIXTURE_OBSERVED_AT + 4000;
const me: Viewer = { key: CONTROLLER, canSign: true };
const watch: Viewer = { key: CONTROLLER, canSign: false };

function setup() {
  const data = createFixtureData();
  const at = (i: string) => {
    const p = data.proposals.find((x) => x.index === i);
    assert.ok(p, `proposal ${i}`);
    return p;
  };
  return { data, snap: data.snapshot, at };
}

test("tabs for the Controller key match the screen spec", () => {
  const { data, snap } = setup();
  const of = (t: Tab) => data.proposals.filter((p) => inTab(t, p, snap, me, NOW)).map((p) => p.index).sort();
  assert.deepEqual(of("needs"), ["6", "7"]);
  assert.deepEqual(of("active"), ["5", "6", "7"]);
  assert.deepEqual(of("history"), ["1", "2", "3", "4"]);
  assert.equal(TABS.length, 3);
});

test("a watched key needs nothing and gets the watch dock", () => {
  const { data, snap, at } = setup();
  assert.equal(data.proposals.filter((p) => needsYou(p, snap, watch, NOW)).length, 0);
  assert.deepEqual(dockState(at("6"), snap, watch, NOW), { kind: "watch" });
});

test("flags, strip edges and simulation verdicts", () => {
  const { at } = setup();
  assert.equal(isFlagged(at("7")), true);
  assert.equal(isFlagged(at("6")), false);
  assert.equal(stripState(at("7"), true, NOW), "flagged");
  assert.equal(stripState(at("6"), true, NOW), "you");
  assert.equal(stripState(at("5"), false, NOW), "waiting");
  assert.equal(stripState(at("3"), false, NOW), "rejected");
  assert.equal(stripState(at("4"), false, NOW), "executed");
  assert.equal(simView(at("7")).verdict, "stop");
  assert.equal(simView(at("5")).verdict, "pass");
  assert.equal(kindWord(at("5")), "Swap");
});

test("dock follows status, vote and time lock", () => {
  const { snap, at } = setup();
  assert.deepEqual(dockState(at("7"), snap, me, NOW), { kind: "vote", flagged: true, approveExecute: false });
  assert.deepEqual(dockState(at("6"), snap, me, NOW), { kind: "vote", flagged: false, approveExecute: false });
  assert.deepEqual(dockState(at("6"), snap, { key: TREASURER, canSign: true }, NOW), { kind: "waiting", more: 1 });
  assert.equal(dockState(at("5"), snap, me, NOW).kind, "locked");
  assert.equal(dockState(at("4"), snap, me, NOW).kind, "settlement");
  assert.equal(dockState(at("3"), snap, me, NOW).kind, "rejected");
  assert.equal(dockState(at("2"), snap, me, NOW).kind, "rejected");
  assert.equal(dockState(at("1"), snap, me, NOW).kind, "none");
  const six = at("6");
  six.read = { ...six.read, match: false };
  assert.deepEqual(dockState(six, snap, me, NOW), { kind: "mismatch" });
});

test("ages read as now, minutes, then a date", () => {
  assert.equal(stripAge(NOW - 5_000, NOW), "now");
  assert.equal(stripAge(NOW - 20 * 60_000, NOW), "20\u00a0min", "number and unit stay on one line");
  assert.match(stripAge(NOW - 3 * 86_400_000, NOW), /^\d{1,2}\s[A-Z][a-z]{2}$/);
});
