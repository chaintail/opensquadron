import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PENDING_ROLES, PRESENT_ROLES, cssVar, v } from "../src/roles.ts";
import { kitCss } from "../src/styles.ts";

const tokensCss = readFileSync(fileURLToPath(import.meta.resolve("@opensquadron/ui-tokens/tokens.css")), "utf8");
const defined = new Set([...tokensCss.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]));

test("every role read without a fallback is in the token file", () => {
  for (const role of PRESENT_ROLES) assert.ok(defined.has(cssVar(role)), `${role} (${cssVar(role)}) is not in tokens.css`);
});

test("pending roles carry a fallback", () => {
  for (const role of Object.keys(PENDING_ROLES) as (keyof typeof PENDING_ROLES)[]) assert.match(v(role), /^var\(--[a-z0-9-]+, .+\)$/);
});

test("role names follow the generator's naming", () => {
  assert.equal(cssVar("color.you.wash"), "--color-you-wash");
  assert.equal(cssVar("motion.holdToConfirmLongMs"), "--motion-hold-to-confirm-long");
  assert.equal(cssVar("space.3"), "--spacing-3");
  assert.equal(cssVar("font.family.mono"), "--font-mono");
  assert.equal(cssVar("layout.controlHeightSmall"), "--layout-control-height-small");
});

test("the stylesheet reads only token variables, its own, or pending fallbacks", () => {
  const pending = new Set(Object.keys(PENDING_ROLES).map(cssVar));
  for (const m of kitCss.matchAll(/var\((--[a-z0-9-]+)(,[^)]*)?\)/g)) {
    const name = m[1] as string;
    const ok = defined.has(name) || pending.has(name) || /^--type-(title|mono)-/.test(name) || name === "--type-title-size-desktop" || /^--os-[a-z-]+$/.test(name);
    assert.ok(ok, `${name} is neither a token nor a pending role`);
  }
  assert.doesNotMatch(kitCss, /#[0-9A-Fa-f]{3,8}\b(?![^(]*\))/, "no raw colour outside a fallback");
});
