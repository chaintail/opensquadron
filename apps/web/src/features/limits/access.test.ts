import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../../data/fixture/index.ts";
import { AGENT, CONTROLLER, DIRECTOR, NEW_KEY, TREASURER } from "../members-change/tests/constants.ts";
import { inspectAccess } from "./access.ts";
import { accessSnapshot } from "./tests/accessFixture.ts";

const snapshot = accessSnapshot(createFixtureData().snapshot);
const names = new Map(snapshot.members.map(m => [m.key, m.label ?? ""]));
const find = (query: string) => inspectAccess(snapshot, names, [NEW_KEY], query);

test("exact addresses are case-sensitive and never substituted by a label or part of a key", () => {
  const spoof = new Map([[TREASURER, CONTROLLER], [DIRECTOR, CONTROLLER.toLowerCase()]]);
  assert.deepEqual(inspectAccess(snapshot, spoof, [], CONTROLLER).spend, []);
  assert.deepEqual(inspectAccess(snapshot, spoof, [], CONTROLLER.toLowerCase()).all, []);
  assert.deepEqual(find(CONTROLLER.slice(0, 20)).all, []);
  assert.deepEqual(find("  " + CONTROLLER + "\n").receive.map(r => r.index), [0]);
  assert.deepEqual(find(AGENT).agent.map(r => r.index), [3]);
});

test("dual roles count each matching limit once and no unrestricted destination becomes a named recipient", () => {
  const byKey = find(TREASURER);
  assert.deepEqual(find("  TrAVel ").all, byKey.all);
  assert.deepEqual(byKey.all.map(r => r.index), [0, 2, 3]);
  assert.deepEqual(byKey.spend.map(r => r.index), [0, 2]);
  assert.deepEqual(byKey.receive.map(r => r.index), [2, 3]);
  assert.deepEqual(byKey.open, []);
  assert.deepEqual(find("").open.map(r => r.index), [1]);
  assert.deepEqual(find(NEW_KEY).receive, []);
});

test("previous agent and outside membership are independent exceptions specific to one spender", () => {
  const found = find(NEW_KEY);
  assert.deepEqual(found.agent, found.outside);
  assert.deepEqual(found.agent.map(r => r.item.address), [snapshot.spendingLimits[1]!.address]);
  assert.deepEqual(find(DIRECTOR).agent, []);
  assert.deepEqual(find(DIRECTOR).outside, []);
  assert.deepEqual(find(DIRECTOR).open.map(r => r.index), [1]);
  assert.deepEqual(inspectAccess(snapshot, names, [], NEW_KEY).agent, []);
  assert.deepEqual(find("").agent.map(r => r.index), [1, 3]);
});

