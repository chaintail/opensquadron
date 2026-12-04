import assert from "node:assert/strict";
import { test } from "node:test";
import { Fraction, f, rounds } from "./fraction.ts";

test("fraction oracle: hand-derived rational and rounding anchors", () => {
  assert.deepEqual(new Fraction(18n, -24n), new Fraction(-3n, 4n));
  assert.equal(f("-0.000").exact(), "0");
  assert.equal(new Fraction(1n, 8n).exact(), "0.125");
  assert.equal(f("9007199254740993.01").plus(f("0.99")).exact(), "9007199254740994");
  assert.equal(new Fraction(1n, 3n).plus(new Fraction(1n, 6n)).exact(), "0.5");
  assert.throws(() => new Fraction(1n, 3n).exact(), /Nonterminating/);
  assert.throws(() => f("1").over(f("0")), /denominator/);
  for (const [input, expected] of [
    ["1.25", ["1.2", "1.3", "1.2", "1.3", "1.2"]],
    ["1.35", ["1.3", "1.4", "1.3", "1.4", "1.4"]],
    ["-1.25", ["-1.2", "-1.3", "-1.3", "-1.2", "-1.2"]],
    ["-1.35", ["-1.3", "-1.4", "-1.4", "-1.3", "-1.4"]],
  ] as const) {
    assert.deepEqual(rounds.map(mode => f(input).at(1, mode)), expected);
  }
  assert.equal(new Fraction(-1n, 3n).at(8, "floor"), "-0.33333334");
  assert.equal(new Fraction(1n, 3n).at(8, "ceil"), "0.33333334");
});
