import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { PACKAGE_ROOT, PROFILE_PATH, brandOutputs, profileText, readTokens, sameOutput, tokenOutputs } from "../src/outputs.ts";
import { cssName, cssValue, toCss } from "../src/generate/css.ts";
import { leaves, type TokenTree } from "../src/model.ts";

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
    if (path.length === 1) continue;
    const name = cssName(path);
    assert.ok(!names.has(name), `${name} written twice`);
    names.add(name);
    assert.ok(css.includes(`  ${name}: ${cssValue(path, value)};\n`), `${path.join(".")} missing`);
  }
  // Names the web shell reads today.
  for (const name of ["--color-surface-base", "--color-text-primary", "--color-line-subtle", "--color-verdict-stop", "--color-focus", "--font-sans", "--font-mono", "--font-numeric", "--text-md", "--leading-normal", "--spacing-3", "--spacing-5", "--radius-lg", "--layout-touch-target", "--motion-fast", "--motion-normal"]) {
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

test("colour-scheme follows the page surface", () => {
  assert.match(toCss(tokens), /color-scheme: light;/);
  const night = JSON.parse(JSON.stringify(tokens)) as { color: { surface: { base: string } } };
  night.color.surface.base = "#0B1019";
  assert.match(toCss(night as unknown as TokenTree), /color-scheme: dark;/);
});
