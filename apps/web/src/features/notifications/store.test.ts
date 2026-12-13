import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultPrefs, migrateEvents, parsePrefs, serializePrefs, subscribed, summary } from "./store.ts";

test("choices survive storage and a linked channel needs its handle", () => {
  const p = defaultPrefs();
  p.telegram = { linked: true, handle: "@ops_crew" };
  p.events.health = false;
  p.test = { at: 1796385600000, ok: true };
  const back = parsePrefs(serializePrefs(p));
  assert.deepEqual(back, p);
  assert.equal(summary(back), "4 of 5 selected");
  assert.deepEqual(subscribed(back).includes("position.health"), false);
  assert.equal(parsePrefs(JSON.stringify({ telegram: { linked: true, handle: "no at sign" } })).telegram.linked, false);
  assert.deepEqual(parsePrefs("{bad"), defaultPrefs());
});

test("legacy storage carries forward event choices without a channel, test, or wallet", () => {
  const prefs = defaultPrefs();
  prefs.events.executed = false;
  prefs.telegram = { linked: true, handle: "@example" };
  prefs.test = { at: Date.now(), ok: true };
  assert.deepEqual(migrateEvents(serializePrefs(prefs)), { ...defaultPrefs(), events: prefs.events });
});

