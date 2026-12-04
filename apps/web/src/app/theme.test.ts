import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePalette, themeAttribute } from "./theme.ts";

test("the theme follows the system unless day or night is chosen", () => {
  assert.equal(resolvePalette(undefined, "day"), "day");
  assert.equal(resolvePalette("system", "night"), "night");
  assert.equal(resolvePalette("night", "day"), "night");
  assert.equal(resolvePalette("day", "night"), "day");
  assert.equal(themeAttribute(undefined), null);
  assert.equal(themeAttribute("system"), null);
  assert.equal(themeAttribute("day"), "day");
});
