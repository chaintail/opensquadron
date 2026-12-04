import { test } from "node:test";
import assert from "node:assert/strict";
import { formation, holdLabels, holdProgress, parseDuration, sparkGeometry } from "../src/logic.ts";

test("hold labels: verb visible, object in the accessible name", () => {
  const l = holdLabels("approve", "proposal 3");
  assert.deepEqual(l, { idle: "Hold to approve", holding: "Keep holding", done: "Opening wallet", accessible: "Hold to approve proposal 3" });
  assert.equal(holdLabels("approve", "proposal 4", true).idle, "Hold to approve anyway");
  for (const v of ["reject", "execute", "cancel"] as const) assert.equal(holdLabels(v, "x").idle, `Hold to ${v}`);
});

test("hold progress is linear and clamped", () => {
  assert.equal(holdProgress(0, 1100), 0);
  assert.equal(holdProgress(550, 1100), 0.5);
  assert.equal(holdProgress(5000, 1100), 1);
  assert.equal(holdProgress(-10, 1100), 0);
  assert.equal(parseDuration(" 1100ms", 1), 1100);
  assert.equal(parseDuration("2.4s", 1), 2400);
  assert.equal(parseDuration("", 2400), 2400);
});

test("formation: darts, gate and count", () => {
  const a = formation({ voters: 3, threshold: 2, approved: 1, rejected: 0, yourTurn: true });
  assert.deepEqual(a.darts, ["approved", "yours", "pending"]);
  assert.equal(a.gateAfter, 2);
  assert.equal(a.met, false);
  assert.equal(a.accessible, "1 of 2 approvals");
  const b = formation({ voters: 3, threshold: 2, approved: 2, rejected: 1 });
  assert.deepEqual(b.darts, ["approved", "approved", "rejected"]);
  assert.equal(b.met, true);
  const c = formation({ voters: 2, threshold: 2, approved: 0, rejected: 1, isRejected: true });
  assert.equal(c.accessible, "1 rejected");
  assert.deepEqual(c.count, { strong: "1", rest: " rejected" });
});

test("sparkline: exact values mapped to the box", () => {
  const g = sparkGeometry(["10", "20", "15"], 200, 50, 5);
  assert.ok(g);
  assert.equal(g.line, "M0 45 L100 5 L200 25");
  assert.deepEqual(g.end, { x: 200, y: 25 });
  assert.equal(g.low, "10");
  assert.equal(g.high, "20");
  assert.equal(sparkGeometry([], 200, 50), null);
  const flat = sparkGeometry(["3", "3"], 100, 40, 4);
  assert.equal(flat?.line, "M0 20 L100 20");
});
