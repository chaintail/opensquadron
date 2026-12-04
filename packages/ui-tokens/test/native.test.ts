import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PACKAGE_ROOT, readTokens } from "../src/outputs.ts";
import { toKotlin } from "../src/generate/kotlin.ts";
import { toSwift } from "../src/generate/swift.ts";
import { classify, androidResourceName } from "../src/generate/native.ts";
import { argbLiteral, dayLeaves, faces, leaves, parseColour, parseShadow, typeRoles } from "../src/model.ts";

const tokens = readTokens();
const kt = toKotlin(tokens);
const swift = toSwift(tokens);

/** nameID 6 (PostScript name) from a TrueType file's name table. */
function postScriptName(ttf: Buffer): string {
  const tables = ttf.readUInt16BE(4);
  for (let i = 0; i < tables; i++) {
    const rec = 12 + i * 16;
    if (ttf.toString("ascii", rec, rec + 4) !== "name") continue;
    const base = ttf.readUInt32BE(rec + 8);
    const count = ttf.readUInt16BE(base + 2);
    const strings = base + ttf.readUInt16BE(base + 4);
    for (let j = 0; j < count; j++) {
      const r = base + 6 + j * 12;
      if (ttf.readUInt16BE(r + 6) !== 6) continue;
      const platform = ttf.readUInt16BE(r);
      const bytes = ttf.subarray(strings + ttf.readUInt16BE(r + 10), strings + ttf.readUInt16BE(r + 10) + ttf.readUInt16BE(r + 8));
      if (platform === 1) return bytes.toString("latin1");
      return Buffer.from(bytes).swap16().toString("utf16le");
    }
  }
  throw new Error("no PostScript name");
}

function balanced(src: string, open: string, close: string): boolean {
  let depth = 0;
  for (const ch of src) {
    if (ch === open) depth++;
    if (ch === close) depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

test("Kotlin and Swift sources are balanced and carry no undefined values", () => {
  for (const src of [kt, swift]) {
    assert.ok(balanced(src, "{", "}"));
    assert.ok(balanced(src, "(", ")"));
    assert.doesNotMatch(src, /undefined|NaN|Infinity|\[object Object\]/);
  }
});

test("every colour of both palettes reaches Kotlin as ARGB and Swift as sRGB", () => {
  for (const { path, value } of [...leaves(tokens), ...dayLeaves(tokens)]) {
    if (classify({ path, value }).kind !== "colour") continue;
    const c = parseColour(String(value));
    assert.ok(kt.includes(`Color(${argbLiteral(c)})`), `${path.join(".")} in Kotlin`);
    assert.ok(swift.includes(`red: ${c.r} / 255, green: ${c.g} / 255, blue: ${c.b} / 255`), `${path.join(".")} in Swift`);
  }
});

test("every type role reaches both platforms", () => {
  for (const [name] of typeRoles(tokens)) {
    assert.match(kt, new RegExp(`val ${name} = OsTypeRole\\(`));
    assert.match(swift, new RegExp(`public static let ${name} = OSTypeRole\\(`));
  }
});

test("value forms are classified by shape and path", () => {
  assert.equal(classify({ path: ["motion", "pressMs"], value: 120 }).kind, "durationMs");
  assert.equal(classify({ path: ["layout", "gutterPhone"], value: 16 }).kind, "length");
  assert.equal(classify({ path: ["font", "size", "md"], value: 15 }).kind, "textSize");
  assert.equal(classify({ path: ["font", "width", "wide"], value: "112%" }).kind, "percent");
  assert.equal(classify({ path: ["layout", "proseMax"], value: "60ch" }).kind, "chars");
  assert.equal(classify({ path: ["motion", "easing", "standard"], value: "cubic-bezier(0.2, 0.7, 0.1, 1)" }).kind, "easing");
  assert.equal(classify({ path: ["mark", "darts", "north"], value: "M32 5 42 25 32 20 22 25Z" }).kind, "string");
  assert.equal(classify({ path: ["color", "surface", "glass"], value: "rgba(241,238,230,.86)" }).kind, "colour");
  assert.equal(androidResourceName("MartianMono.ttf"), "martian_mono");
  assert.equal(androidResourceName("OSSans-Semibold.ttf"), "os_sans_semibold");
  assert.equal(androidResourceName("OSMono-Bold.ttf"), "os_mono_bold");
});

test("both palettes reach both platforms under the same names", () => {
  for (const name of ["OsColor", "OsColorDay", "OsElevation", "OsElevationDay"]) assert.match(kt, new RegExp(`^object ${name} \\{`, "m"));
  for (const name of ["OSColor", "OSColorDay", "OSElevation", "OSElevationDay"]) assert.match(swift, new RegExp(`^public enum ${name} \\{`, "m"));
  const night = kt.slice(kt.indexOf("object OsColor {"), kt.indexOf("\n}\n", kt.indexOf("object OsColor {")));
  const day = kt.slice(kt.indexOf("object OsColorDay {"), kt.indexOf("\n}\n", kt.indexOf("object OsColorDay {")));
  const names = (src: string) => [...src.matchAll(/(?:val|object) (\w+)/g)].map((m) => m[1]).slice(1);
  assert.deepEqual(names(day), names(night));
});

test("every font file reaches both platforms", () => {
  for (const f of faces(tokens)) {
    for (const file of f.files) {
      assert.ok(kt.includes(`resource = "${androidResourceName(`${file.base}.ttf`)}"`), file.base);
      assert.ok(swift.includes(`file: "${file.base}.ttf", postScriptName: "${file.base === "Archivo" ? "Archivo-Regular" : file.base}"`), file.base);
      assert.equal(file.postScriptName, postScriptName(readFileSync(`${PACKAGE_ROOT}fonts/${file.base}.ttf`)), `${file.base}.ttf PostScript name`);
    }
  }
  assert.match(kt, /enum class OsFontFamily \{ Sans, Mono, Brand \}/);
});

test("each type role keeps its family on both platforms", () => {
  for (const [name, r] of typeRoles(tokens)) {
    const pascalFamily = r.family.charAt(0).toUpperCase() + r.family.slice(1);
    assert.match(kt, new RegExp(`val ${name} = OsTypeRole\\(\\n        family = OsFontFamily\\.${pascalFamily},`), `${name} in Kotlin`);
    assert.match(swift, new RegExp(`public static let ${name} = OSTypeRole\\(\\n        family: \\.${r.family},`), `${name} in Swift`);
  }
  assert.match(kt, /val wordmark = OsTypeRole\(\n        family = OsFontFamily\.Brand,/);
});

test("negative values keep their sign on both platforms", () => {
  assert.match(kt, /tracking = \(-0\.025\)\.em/);
  assert.match(kt, /val viewOutShift = \(-10\)\.dp/);
  assert.match(swift, /trackingEm: -0\.025/);
  assert.equal(parseShadow("0 10px 30px -18px rgba(14,19,29,.35)")[0]?.spread, -18);
  assert.equal(parseShadow("0 24px 64px rgba(0,0,0,.6), 0 0 0 1px rgba(236,233,224,.11)")[1]?.spread, 1);
});

test("reserved words are escaped", () => {
  assert.match(swift, /public static let `open` = Color/);
});
