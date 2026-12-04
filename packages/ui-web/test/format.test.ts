import { test } from "node:test";
import assert from "node:assert/strict";
import { compareExact, keepUnits, leverage, percent, rawToExact, shareOf, sumExact, tokenAmount, tokenFromRaw, usd, usdParts } from "../src/format/number.ts";
import { age, clock, countdown, shortKey } from "../src/format/time.ts";

const NB = " ";

test("money: two decimals, grouping, true minus, explicit plus", () => {
  assert.equal(usd("319.53", "halfEven"), "$319.53");
  assert.equal(usd("-1.2", "halfEven"), "−$1.20");
  assert.equal(usd("0.42", "halfEven", "always"), "+$0.42");
  assert.equal(usd("1912450", "halfEven"), "$1,912,450.00");
  assert.equal(usd("0", "halfEven", "always"), "$0.00");
  assert.equal(usd("-0.001", "halfEven"), "$0.00", "a value that rounds to zero carries no sign");
  assert.equal(usd("123456789012345678.99", "halfEven"), "$123,456,789,012,345,678.99", "never truncated, no float on the way");
});

test("money: rounding is the named mode", () => {
  assert.equal(usd("0.125", "halfEven"), "$0.12");
  assert.equal(usd("0.135", "halfEven"), "$0.14");
  assert.equal(usd("0.121", "ceil"), "$0.13");
  assert.equal(usd("-0.129", "towardZero"), "−$0.12");
  assert.equal(usd("-0.121", "floor"), "−$0.13");
  assert.throws(() => usd("1.5", "nearest" as never), /named rounding/);
  assert.throws(() => usd("1e3", "halfEven"), /exact decimal/);
  assert.throws(() => usd(1.5 as never, "halfEven"), /exact decimal/);
});

test("hero parts set the cents apart", () => {
  assert.deepEqual(usdParts("1284319.534", "halfEven"), { sign: "", symbol: "$", whole: "1,284,319", cents: ".53" });
});

test("token amounts carry their unit on the same line", () => {
  assert.equal(tokenAmount("1.99764", "SOL", 9, "halfEven"), `1.9976${NB}SOL`);
  assert.equal(tokenAmount("59.8449", "USDC", 6, "halfEven"), `59.84${NB}USDC`);
  assert.equal(tokenAmount("12.123456789", "JUP", 6, "halfEven"), `12.123457${NB}JUP`);
  assert.equal(tokenAmount("3.5", "BONK", 5, "halfEven"), `3.50000${NB}BONK`);
  assert.equal(tokenFromRaw("1997600000", 9, "SOL", "halfEven"), `1.9976${NB}SOL`);
  assert.equal(rawToExact("5", 6), "0.000005");
  assert.equal(rawToExact("1000000", 6), "1");
});

test("percent and leverage", () => {
  assert.equal(percent("50.1", 1, "halfEven"), "50.1%");
  assert.equal(percent("2.4", 1, "halfEven", "always"), "+2.4%");
  assert.equal(percent("-0.8", 1, "halfEven", "always"), "−0.8%");
  assert.equal(leverage("2.987", "halfEven"), "2.99x");
});

test("exact helpers for bars and charts", () => {
  assert.equal(compareExact("1.10", "1.1"), 0);
  assert.equal(compareExact("-2", "1"), -1);
  assert.equal(sumExact(["0.1", "0.2"]), "0.3");
  assert.equal(shareOf("1", "3"), "33.33");
  assert.equal(shareOf("5", "0"), "0");
});

test("ages, clock, countdown", () => {
  assert.equal(age(4200), `4${NB}s`);
  assert.equal(age(180000), `3${NB}min`);
  assert.equal(age(7200000), `2${NB}h`);
  assert.equal(age(5 * 86400000), `5${NB}d`);
  const now = Date.UTC(2026, 11, 4, 14, 2);
  assert.equal(clock(now, now, "UTC"), "14:02");
  assert.equal(clock(Date.UTC(2026, 11, 3, 9, 5), now, "UTC"), `3${NB}Dec${NB}09:05`);
  assert.equal(clock(Date.UTC(2025, 0, 2, 23, 59), now, "UTC"), `2${NB}Jan${NB}2025${NB}23:59`);
  assert.equal(countdown(42000), "0:42");
  assert.equal(countdown(41001), "0:42", "seconds round up");
  assert.equal(countdown(725000), "12:05");
  assert.equal(countdown(3723000), "1:02:03");
  assert.equal(countdown(-5), "0:00");
});

test("keys: four and four", () => {
  assert.equal(shortKey("5Fq2tHnXkJ8wQyZr3vB7mLp4sD9cE6aN1uGhWd8K"), "5Fq2…Wd8K");
});

test("titles keep numbers with their units", () => {
  assert.equal(keepUnits("Swap 250 SOL for at least 46,180 USDC"), `Swap 250${NB}SOL for at least 46,180${NB}USDC`);
  assert.equal(keepUnits("Wait 1 min"), `Wait 1${NB}min`);
  assert.equal(keepUnits("2 of 3 approve"), "2 of 3 approve");
});
