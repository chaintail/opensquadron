import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePalette, themeAttribute } from "./theme.ts";
import { applyPatch, defaultSettings, parseStored, serialize } from "./settings.ts";

const hosted = { serverUrl: "https://api.opensquadron.example" };

test("the theme follows the system unless day or night is chosen", () => {
  assert.equal(resolvePalette(undefined, "day"), "day");
  assert.equal(resolvePalette("system", "night"), "night");
  assert.equal(resolvePalette("night", "day"), "night");
  assert.equal(resolvePalette("day", "night"), "day");
  assert.equal(themeAttribute(undefined), null);
  assert.equal(themeAttribute("system"), null);
  assert.equal(themeAttribute("day"), "day");
});

test("the theme setting: absent means the system, day or night survive a reload", () => {
  const base = defaultSettings(hosted);
  assert.equal(base.theme, undefined, "absent means the system setting");
  const day = applyPatch(base, { theme: "day" });
  assert.ok(day.ok && day.settings.theme === "day");
  assert.equal(day.ok && parseStored(serialize(day.settings), hosted).theme, "day");
  const back = day.ok ? applyPatch(day.settings, { theme: "system" }) : null;
  assert.ok(back?.ok && !("theme" in back.settings));
  assert.equal(parseStored(JSON.stringify({ theme: "sepia" }), hosted).theme, undefined);
  assert.deepEqual(applyPatch(base, { theme: "sepia" as never }), { ok: false, error: { field: "theme", problem: "invalid" } });
});
