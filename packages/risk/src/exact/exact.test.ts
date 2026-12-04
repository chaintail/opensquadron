import { test } from "node:test";
import assert from "node:assert/strict";
import { add, subtract, multiply, divide, compare, abs, negate, normalize, sum, quantize, fromRaw, toRaw } from "./index.ts";

test("exact arithmetic table: fractions, signs, cancellation and values above 2^53", () => {
  for (const [operation, left, right, expected] of [
    [add, "0.1", "0.2", "0.3"],
    [add, "9007199254740993", "0.000000001", "9007199254740993.000000001"],
    [add, "-1.25", "0.25", "-1"],
    [subtract, "1", "1.000000001", "-0.000000001"],
    [subtract, "-5", "-7.25", "2.25"],
    [multiply, "-1.25", "-0.08", "0.1"],
    [multiply, "18446744073709551615", "2", "36893488147419103230"],
    [multiply, "0.000000001", "0.000000001", "0.000000000000000001"],
  ] as const) assert.equal(operation(left, right), expected);
  for (const [input, expected] of [["-0.000", "0"], ["123.4500", "123.45"], ["-0.00100", "-0.001"]]) {
    assert.equal(normalize(input!), expected);
  }
  assert.equal(sum([]), "0");
  assert.equal(sum(["100000000000000000000", "-100000000000000000000", "0.1"]), "0.1");
  assert.equal(abs("-2.500"), "2.5");
  assert.equal(negate("0"), "0");
  assert.equal(compare("-0.01", "0"), -1);
  assert.equal(compare("1.00", "1"), 0);
  assert.equal(compare("9007199254740993", "9007199254740992"), 1);
});

test("division table: named rounding in both directions and half-even ties", () => {
  for (const [a, b, places, rounding, expected] of [
    ["1", "3", 6, "towardZero", "0.333333"],
    ["1", "3", 2, "awayFromZero", "0.34"],
    ["-1", "3", 2, "floor", "-0.34"],
    ["1", "-3", 2, "ceil", "-0.33"],
    ["-1", "-3", 2, "ceil", "0.34"],
    ["1", "3", 2, "floor", "0.33"],
    ["1", "8", 2, "halfEven", "0.12"],
    ["3", "8", 2, "halfEven", "0.38"],
    ["-1", "8", 2, "halfEven", "-0.12"],
    ["-3", "8", 2, "halfEven", "-0.38"],
    ["5", "2", 0, "halfEven", "2"],
    ["7", "2", 0, "halfEven", "4"],
    ["0.00000000001", "0.00000000002", 3, "halfEven", "0.5"],
    ["10", "4", 4, "floor", "2.5"],
    ["0", "-3", 4, "awayFromZero", "0"],
  ] as const) assert.equal(divide(a, b, { places, rounding }), expected);
  assert.equal(quantize("9.999", { places: 2, rounding: "halfEven" }), "10");
});

test("raw amount table: u64 boundaries, token decimals and explicit dust rounding", () => {
  for (const [raw, decimals, expected] of [
    ["0", 9, "0"], ["1", 9, "0.000000001"], ["1234500", 6, "1.2345"],
    ["18446744073709551615", 0, "18446744073709551615"],
    ["18446744073709551615", 9, "18446744073.709551615"],
    ["1", 255, "0." + "0".repeat(254) + "1"],
  ] as const) {
    assert.equal(fromRaw(raw, decimals), expected);
    assert.equal(toRaw(expected, decimals, "towardZero"), raw);
  }
  assert.equal(toRaw("1.2345678", 6, "floor"), "1234567");
  assert.equal(toRaw("1.2345678", 6, "ceil"), "1234568");
});

test("invalid exact values, raw amounts, precision and rounding fail closed", () => {
  for (const input of ["", " 1", "1 ", "1e3", "NaN", "Infinity", "+1", "01", ".1", "1.", "--1", 1]) {
    assert.throws(() => normalize(input as string));
  }
  for (const input of ["-1", "01", "1.0", "18446744073709551616"]) assert.throws(() => fromRaw(input, 6));
  for (const decimals of [-1, 256, 0.5, NaN, Infinity]) assert.throws(() => fromRaw("1", decimals));
  for (const places of [-1, 10001, 0.5, NaN, Infinity]) assert.throws(() => divide("1", "2", { places, rounding: "floor" }));
  assert.throws(() => divide("1", "0", { places: 2, rounding: "halfEven" }));
  assert.throws(() => divide("1", "2", { places: 2, rounding: "unknown" as "floor" }));
  assert.throws(() => toRaw("-0.00001", 0, "ceil"));
  assert.throws(() => toRaw("18446744073709551616", 0, "floor"));
});

test("bounded exact identities and raw round trips", () => {
  for (let i = -40n; i <= 40n; i += 1n) {
    const a = divide(i.toString(), "1000", { places: 3, rounding: "towardZero" });
    const b = "9007199254740993.123456789";
    assert.equal(subtract(add(a, b), b), a);
    assert.equal(add(a, negate(a)), "0");
    assert.equal(divide(multiply(a, "8"), "8", { places: 3, rounding: "halfEven" }), a);
  }
});
