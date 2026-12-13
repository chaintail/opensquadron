import { test } from "node:test";
import assert from "node:assert/strict";
import * as risk from "@opensquadron/risk";
import { Ratio, compare, normalize, subtract } from "../src/exact.ts";

const PAIRS: [string, string][] = [["0", "0"], ["1.50", "1.5"], ["-0.001", "0"], ["5000000000", "3250000000"], ["3599.99", "3600"], ["-12.3400", "7"]];

test("Ratio rounds as named and compares without rounding", () => {
  const r = new Ratio("493.374", "691", "100");
  assert.equal(r.compare("71.4"), 0);
  const third = new Ratio("1", "3", "100");
  assert.equal(third.toExact(2, "floor"), "33.33");
  assert.equal(third.toExact(2, "ceil"), "33.34");
  assert.equal(third.toExact(2, "halfEven"), risk.divide("100", "3", { places: 2, rounding: "halfEven" }));
  assert.equal(third.compare("33.33"), 1);
  assert.equal(third.compare("33.34"), -1);
  assert.equal(new Ratio("-1", "8").toExact(2, "halfEven"), risk.divide("-1", "8", { places: 2, rounding: "halfEven" }));
  assert.equal(new Ratio("5", "-2").toExact(0, "floor"), "-3");
  assert.throws(() => new Ratio("1", "0"), RangeError);
  assert.throws(() => compare("1e3", "1"), TypeError);
});
