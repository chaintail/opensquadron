import { test } from "node:test";
import assert from "node:assert/strict";
import { tokensToThemeCss } from "./tokens.ts";

test("colours, spacing, radius and type feed Tailwind namespaces", () => {
  const { vars, theme, root } = tokensToThemeCss({
    color: { surface: { base: "#000000" }, focus: "#ffffff" },
    space: { "4": 16 },
    radius: { md: 8 },
    font: { family: { mono: "ui-monospace" }, size: { sm: 14 }, weight: { medium: 500 }, lineHeight: { tight: 1.2 }, numeric: "tabular-nums" },
    layout: { touchTarget: 48 },
    motion: { fastMs: 120 },
  });
  assert.equal(vars.get("--color-surface-base"), "#000000");
  assert.equal(vars.get("--color-focus"), "#ffffff");
  assert.equal(vars.get("--spacing-4"), "16px");
  assert.equal(vars.get("--radius-md"), "8px");
  assert.equal(vars.get("--font-mono"), "ui-monospace");
  assert.equal(vars.get("--text-sm"), "14px");
  assert.equal(vars.get("--font-weight-medium"), "500");
  assert.equal(vars.get("--leading-tight"), "1.2");
  assert.equal(vars.get("--font-numeric"), "tabular-nums");
  assert.equal(vars.get("--layout-touch-target"), "48px");
  assert.equal(vars.get("--motion-fast"), "120ms");
  assert.match(theme, /^@theme static \{/);
  assert.match(theme, /--color-\*: initial;/);
  assert.match(root, /--layout-touch-target: 48px;/);
  assert.doesNotMatch(theme, /--layout-/);
});

test("type roles name a font face and a text transform, as tokens.css does", () => {
  const { vars } = tokensToThemeCss({
    font: { family: { sans: "\"Archivo\", sans-serif", mono: "\"Martian Mono\", monospace" } },
    type: { label: { family: "sans", case: "none" }, tag: { family: "mono", case: "upper" } },
  });
  assert.equal(vars.get("--type-label-family"), "var(--font-sans)");
  assert.equal(vars.get("--type-tag-family"), "var(--font-mono)");
  assert.equal(vars.get("--type-label-case"), "none");
  assert.equal(vars.get("--type-tag-case"), "uppercase");
});

