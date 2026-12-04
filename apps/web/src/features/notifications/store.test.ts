import { test } from "node:test";
import assert from "node:assert/strict";
import { PUSH_TYPES } from "@opensquadron/contracts";
import { describePush } from "@opensquadron/decode";
import { defaultPrefs, EVENTS, parsePrefs, serializePrefs, subscribed, summary, testLine } from "./store.ts";

test("each event toggle is a push type the wording table words", () => {
  assert.equal(EVENTS.length, 5);
  for (const e of EVENTS) {
    assert.ok((PUSH_TYPES as readonly string[]).includes(e.type), e.type);
    assert.ok(describePush(e.type, { index: "7", market: "SOL-PERP" }).title.length > 0, e.type);
  }
});

test("a new device has every event on and Telegram not linked", () => {
  const p = defaultPrefs();
  assert.equal(summary(p), "Not linked");
  assert.deepEqual(subscribed(p), ["proposal.new", "proposal.approved", "proposal.unlocked", "proposal.executed", "position.health"]);
});

test("choices survive storage and a linked channel needs its handle", () => {
  const p = defaultPrefs();
  p.telegram = { linked: true, handle: "@ops_crew" };
  p.events.health = false;
  p.test = { at: 1796385600000, ok: true };
  const back = parsePrefs(serializePrefs(p));
  assert.deepEqual(back, p);
  assert.equal(summary(back), "Telegram on");
  assert.deepEqual(subscribed(back).includes("position.health"), false);
  assert.equal(parsePrefs(JSON.stringify({ telegram: { linked: true, handle: "no at sign" } })).telegram.linked, false);
  assert.deepEqual(parsePrefs("{bad"), defaultPrefs());
});

test("the test line reads 24-hour time and adds the date on another day", () => {
  const at = Date.UTC(2026, 11, 3, 14, 2);
  assert.equal(testLine({ at, ok: true }, at + 60_000, "UTC"), "Test sent 14:02");
  assert.equal(testLine({ at, ok: true }, at + 86_400_000, "UTC"), "Test sent 3 Dec 14:02");
});
