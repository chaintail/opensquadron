import { test } from "node:test";
import assert from "node:assert/strict";
import { tokens } from "@opensquadron/ui-tokens";
import { tokensToThemeCss } from "./tokens.ts";

function leaves(node: unknown, path: string[] = []): string[][] {
  if (typeof node !== "object" || node === null) return [path];
  return Object.entries(node).flatMap(([k, v]) => leaves(v, [...path, k]));
}

test("every token leaf becomes exactly one variable", () => {
  const css = tokensToThemeCss(tokens);
  const expected = leaves(tokens).filter((p) => !(p.length === 1 && (p[0] === "name" || p[0] === "version")));
  assert.equal(css.vars.size, expected.length);
});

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
