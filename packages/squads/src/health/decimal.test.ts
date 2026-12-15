import assert from "node:assert/strict";
import test from "node:test";
import { compareExact } from "./decimal.ts";

test("compareExact validates both operands on mixed signs and normalizes -0", () => {
  assert.equal(compareExact("-0", "0"), 0);
  assert.equal(compareExact("0", "-0"), 0);
  assert.equal(compareExact("-0.00", "0.0"), 0);
  assert.equal(compareExact("-1.5", "1.5"), -1);
  assert.equal(compareExact("1.5", "-1.5"), 1);
  assert.throws(() => compareExact("-garbage", "1"), /Invalid exact decimal/);
  assert.throws(() => compareExact("1", "-garbage"), /Invalid exact decimal/);
  assert.throws(() => compareExact("--5", "1"), /Invalid exact decimal/);
});
