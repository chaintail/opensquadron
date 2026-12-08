import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { PACKAGE_ROOT, PROFILE_PATH, brandOutputs, profileText, readTokens, sameOutput, tokenOutputs } from "../src/outputs.ts";
import { cssName, cssValue, toCss } from "../src/generate/css.ts";
import { DAY, at, dayLeaves, faces, kebab, leaves, themed, type TokenTree } from "../src/model.ts";

const tokens = readTokens();

test("the build writes exactly three outputs and they match tokens.json byte for byte", () => {
  const outputs = tokenOutputs(tokens);
  assert.deepEqual([...outputs.keys()], ["out/tokens.css", "out/Tokens.kt", "out/Tokens.swift"]);
  for (const [rel, text] of outputs) {
    assert.equal(readFileSync(`${PACKAGE_ROOT}${rel}`, "utf8"), text, `${rel} is stale; run the build`);
  }
});

test("generation is byte-stable across runs", () => {
  const a = tokenOutputs(readTokens());
  const b = tokenOutputs(JSON.parse(JSON.stringify(readTokens())) as TokenTree);
  for (const [rel, text] of a) assert.equal(b.get(rel), text, rel);
  const pa = brandOutputs(tokens);
  const pb = brandOutputs(tokens);
  for (const [rel, data] of pa) assert.ok(Buffer.from(data).equals(Buffer.from(pb.get(rel) ?? "")), rel);
});

test("build --check exits 0 on the committed outputs", () => {
  const out = execFileSync(process.execPath, [`${PACKAGE_ROOT}src/cli/build.ts`, "--check"], { encoding: "utf8" });
  assert.match(out, /3 outputs match tokens\.json/);
});

test("brand files and profile tables match tokens.json", () => {
  for (const [rel, data] of brandOutputs(tokens)) {
    const file = `${PACKAGE_ROOT}${rel}`;
    assert.ok(existsSync(file), `${rel} missing; run src/cli/assets.ts`);
    assert.ok(sameOutput(data, readFileSync(file)), `${rel} is stale; run src/cli/assets.ts`);
  }
  const profile = readFileSync(PROFILE_PATH, "utf8");
  assert.equal(profileText(tokens, profile), profile, "profile tables are stale; run src/cli/assets.ts");
});

test("every token leaf becomes one CSS variable, named as the web shell names it", () => {
  const css = toCss(tokens);
  const names = new Set<string>();
  for (const { path, value } of leaves(tokens)) {
    if (path.length === 1 || path[0] === DAY) continue;
    if (path[0] === "font" && path[1] === "face") continue; // written as @font-face rules
    const name = cssName(path);
    assert.ok(!names.has(name), `${name} written twice`);
    names.add(name);
    assert.ok(css.includes(`  ${name}: ${cssValue(path, value)};\n`), `${path.join(".")} missing`);
  }
  // Every custom property name is a valid dashed ident (no spaces or other separators).
  for (const m of css.matchAll(/^\s*(--[^:]+):/gm)) assert.match(m[1] ?? "", /^--[A-Za-z0-9_-]+$/, `${m[1]} is not a valid custom property name`);
  // Names the web shell reads today.
  for (const name of ["--color-surface-base", "--color-text-primary", "--color-line-subtle", "--color-verdict-stop", "--color-focus", "--font-sans", "--font-mono", "--font-brand", "--font-numeric", "--text-md", "--leading-normal", "--spacing-3", "--spacing-5", "--radius-lg", "--layout-touch-target", "--motion-fast", "--motion-normal"]) {
    assert.ok(names.has(name), `${name} is read by apps/web`);
  }
});

test("CSS units follow the path rule", () => {
  assert.equal(cssValue(["motion", "pressMs"], 120), "120ms");
  assert.equal(cssName(["motion", "pressMs"]), "--motion-press");
  assert.equal(cssValue(["font", "weight", "regular"], 420), "420");
  assert.equal(cssValue(["type", "body", "lineHeight"], 1.45), "1.45");
  assert.equal(cssValue(["layout", "gutterPhone"], 16), "16px");
  assert.equal(cssValue(["type", "placard", "family"], "sans"), "var(--font-sans)");
  assert.equal(cssValue(["type", "placard", "case"], "upper"), "uppercase");
});

/** The CSS text of one rule block, found by its exact opening line. */
function block(css: string, opening: string): string {
  const i = css.indexOf(`${opening}\n`);
  assert.ok(i >= 0, `${opening} missing`);
  return css.slice(i, css.indexOf("\n}", i));
}

test("night is the :root palette; day follows the system setting or data-theme, under the same names", () => {
  const css = toCss(tokens);
  const root = block(css, ":root {");
  const system = block(css, '  :root:not([data-theme="night"]) {');
  const forced = block(css, ':root[data-theme="day"] {');
  assert.match(root, /color-scheme: dark;/);
  assert.match(system, /color-scheme: light;/);
  assert.match(forced, /color-scheme: light;/);
  assert.ok(css.indexOf("@media (prefers-color-scheme: light) {\n  :root:not([data-theme=\"night\"]) {") > 0);
  for (const { path, value } of dayLeaves(tokens)) {
    const line = `${cssName(path)}: ${cssValue(path, value)};`;
    assert.ok(root.includes(`  ${cssName(path)}: `), `${path.join(".")} has no night value`);
    assert.ok(system.includes(`    ${line}\n`) || system.endsWith(`    ${line}`), `${path.join(".")} missing from the system day block`);
    assert.ok(forced.includes(`  ${line}\n`) || forced.endsWith(`  ${line}`), `${path.join(".")} missing from data-theme="day"`);
  }
});

test("every colour role exists in both palettes, and the day palette names nothing else", () => {
  const night = leaves(tokens).filter((l) => l.path[0] === "color").map((l) => l.path.join("."));
  const day = dayLeaves(tokens).filter((l) => l.path[0] === "color").map((l) => l.path.join("."));
  assert.deepEqual([...day].sort(), [...night].sort());
  for (const { path } of dayLeaves(tokens)) assert.ok(path[0] === "color" || path[0] === "elevation", `day.${path.join(".")}`);
  for (const { path } of dayLeaves(tokens)) assert.notEqual(at(tokens, path), undefined, `day.${path.join(".")} has no night role`);
  assert.equal(at(themed(tokens, "day"), ["color", "surface", "base"]), at(tokens, [DAY, "color", "surface", "base"]));
});

test("one @font-face per font file, each file shipped", () => {
  const css = toCss(tokens);
  for (const f of faces(tokens)) {
    for (const file of f.files) {
      assert.ok(css.includes(`  font-family: "${f.name}";\n  src: url("../fonts/${file.base}.woff2") format("woff2");`), file.base);
      for (const ext of ["woff2", "ttf"]) assert.ok(existsSync(`${PACKAGE_ROOT}fonts/${file.base}.${ext}`), `${file.base}.${ext}`);
    }
  }
});

/** Every role the Cut 1 screen specs name (docs/design/screens/cut1/README.md, "Token roles"). */
const SPEC_ROLES = [
  "color.surface.base", "color.surface.sunken", "color.surface.raised", "color.surface.inset", "color.surface.overlay",
  "color.line.subtle", "color.line.strong", "color.line.tick",
  "color.text.primary", "color.text.secondary", "color.text.muted", "color.text.inverse",
  "color.you.base", "color.you.wash", "color.machine.base", "color.machine.wash",
  "color.verdict.pass", "color.verdict.passWash", "color.verdict.review", "color.verdict.reviewWash",
  "color.verdict.stop", "color.verdict.stopWash", "color.pnl.up", "color.pnl.down", "color.focus",
  "font.family.sans", "font.family.mono", "font.lineHeight.tight", "font.lineHeight.normal", "font.numeric",
  "space.1", "space.2", "space.3", "space.4", "space.5", "space.6", "space.7",
  "layout.gutter", "layout.gutterWide", "layout.sideWidth", "layout.topbarHeight", "layout.appbarHeight",
  "layout.tabbarHeight", "layout.contentMax", "layout.readingMax", "layout.controlHeight", "layout.controlHeightSmall",
  "layout.touchTarget", "layout.stripEdge",
  "radius.sm", "radius.md", "radius.lg", "radius.pill", "elevation.card", "elevation.lift",
  "motion.fastMs", "motion.normalMs", "motion.sheetMs", "motion.exitMs", "motion.highlightMs",
  "motion.holdToConfirmMs", "motion.holdToConfirmLongMs", "motion.ease.out", "motion.ease.inOut",
];
const SPEC_TYPE_ROLES = ["display", "title", "figure", "heading", "placard", "body", "label", "caption", "mono", "monoSmall"];

test("every role the Cut 1 screen specs name is a CSS variable or a type class", () => {
  const css = readFileSync(`${PACKAGE_ROOT}out/tokens.css`, "utf8");
  for (const role of SPEC_ROLES) {
    const path = role.split(".");
    const value = at(tokens, path);
    assert.ok(typeof value === "string" || typeof value === "number", `${role} missing from tokens.json`);
    assert.ok(css.includes(`  ${cssName(path)}: ${cssValue(path, value)};\n`), `${role} missing from out/tokens.css`);
  }
  for (const name of SPEC_TYPE_ROLES) assert.ok(css.includes(`\n.type-${kebab(name)} {\n`), `type.${name} missing from out/tokens.css`);
  assert.match(css, /--font-weight-/);
});

test("spec role names carry the same value as the older role they share an entry value with", () => {
  const same: [string, string][] = [
    ["color.surface.sunken", "color.surface.secondary"],
    ["color.you.wash", "color.you.surface"],
    ["color.machine.wash", "color.machine.surface"],
    ["color.verdict.pass", "color.cleared.text"],
    ["color.verdict.passWash", "color.cleared.surface"],
    ["color.verdict.reviewWash", "color.caution.surface"],
    ["color.verdict.stopWash", "color.stop.surface"],
    ["color.focus", "color.you.base"],
    ["type.title", "type.pageTitle"],
    ["type.mono", "type.identifier"],
    ["layout.gutter", "layout.gutterPhone"],
    ["layout.gutterWide", "layout.gutterDesktop"],
    ["layout.sideWidth", "layout.sidebar"],
    ["layout.topbarHeight", "layout.topBar"],
    ["layout.appbarHeight", "layout.appBar"],
    ["layout.tabbarHeight", "layout.tabBar"],
    ["layout.stripEdge", "stroke.stripEdge"],
    ["motion.sheetMs", "motion.enterMs"],
    ["motion.holdToConfirmLongMs", "motion.holdToConfirmFlaggedMs"],
    ["motion.ease.out", "motion.easing.standard"],
    ["layout.queueMin", "layout.queueMax"],
  ];
  for (const theme of ["night", "day"] as const) {
    const t = themed(tokens, theme);
    for (const [spec, older] of same) assert.deepEqual(at(t, spec.split(".")), at(t, older.split(".")), `${theme}: ${spec} differs from ${older}`);
  }
  // Onyx's hold drains from full in a third of its fill time; exits stay shorter than enters.
  assert.equal(Number(at(tokens, ["motion", "holdReleaseMs"])), Math.round(Number(at(tokens, ["motion", "holdToConfirmMs"])) / 3.2));
  assert.ok(Number(at(tokens, ["motion", "exitMs"])) < Number(at(tokens, ["motion", "sheetMs"])), "exits are shorter than enters");
  assert.ok(Number(at(tokens, ["motion", "highlightMs"])) <= 1000, "a value tint fades within 1000 ms");
});
