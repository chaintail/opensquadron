import assert from "node:assert/strict";
import test from "node:test";
import { sqrtCeil } from "./exact.ts";

test("sqrtCeil uses pure BigInt arithmetic without JS Number overflow above 2^1024", () => {
  assert.equal(sqrtCeil("100", 2), "10");
  assert.equal(sqrtCeil("2", 6), "1.414214");
  // 10^400 exceeds Number.MAX_VALUE (~1.8e308); sqrt(10^400) = 10^200.
  const huge = "1" + "0".repeat(400);
  assert.equal(sqrtCeil(huge, 0), "1" + "0".repeat(200));
});
