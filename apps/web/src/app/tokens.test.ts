import { test } from "node:test";
import assert from "node:assert/strict";
import { tokens } from "@opensquadron/ui-tokens";
import { tokensToThemeCss } from "./tokens.ts";

function leaves(node: unknown, path: string[] = []): string[][] {
  if (typeof node !== "object" || node === null) return [path];
  return Object.entries(node).flatMap(([k, v]) => leaves(v, [...path, k]));
}

test("every token leaf becomes exactly one variable; day and font faces are not night variables", () => {
  const css = tokensToThemeCss(tokens);
  const expected = leaves(tokens).filter((p) => !(p.length === 1 && (p[0] === "name" || p[0] === "version")) && p[0] !== "day" && !(p[0] === "font" && p[1] === "face"));
  assert.equal(css.vars.size, expected.length);
  for (const name of css.vars.keys()) assert.match(name, /^--[a-z0-9-]+$/, `${name} is a valid custom property name`);
});

test("the day palette is written under the night names, for a light system or data-theme=day", () => {
  const { root, day, vars } = tokensToThemeCss(tokens);
  assert.equal(day.size, leaves((tokens as unknown as { day: object }).day).length);
  for (const name of day.keys()) assert.ok(vars.has(name), `${name} has a night value`);
  assert.equal(day.get("--color-surface-base"), tokens.day.color.surface.base);
  assert.equal(vars.get("--color-surface-base"), tokens.color.surface.base);
  assert.match(root, /^:root \{\n  color-scheme: dark;/);
  assert.match(root, /@media \(prefers-color-scheme: light\) \{\n  :root:not\(\[data-theme="night"\]\) \{\n    color-scheme: light;/);
  assert.match(root, /:root\[data-theme="day"\] \{\n  color-scheme: light;\n  --color-surface-base: /);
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

test("every type role resolves to a declared family", () => {
  const { vars } = tokensToThemeCss(tokens);
  const families = [...vars].filter(([name]) => /^--type-.*-family$/.test(name));
  assert.ok(families.length > 0);
  for (const [name, value] of families) {
    const face = /^var\((--font-[a-z]+)\)$/.exec(value)?.[1];
    assert.ok(face && vars.has(face), `${name} is ${value}`);
  }
});

test("the phone layout holds below layout.desktopMin", () => {
  const { theme } = tokensToThemeCss(tokens);
  assert.match(theme, new RegExp(`--breakpoint-md: ${tokens.layout.desktopMin}px;`));
});
