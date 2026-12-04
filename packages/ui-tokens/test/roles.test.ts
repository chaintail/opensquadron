import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PACKAGE_ROOT, PROFILE_PATH, readTokens } from "../src/outputs.ts";
import { MINIMUM, PAIRINGS, TYPE_USE, measure } from "../src/generate/profile.ts";
import { at, contrast, isColour, leaves, typeRoles } from "../src/model.ts";

const tokens = readTokens();

test("every text role reaches 4.5:1 and every graphic role 3:1 where it is drawn", () => {
  for (const m of measure(tokens)) {
    if (m.need === "structure") continue;
    assert.ok(m.pass, `${m.role} ${m.value}: lowest ${m.lowest.toFixed(2)} < ${MINIMUM[m.need]}`);
  }
});

test("every colour token has a measured pairing or is a surface", () => {
  const measured = new Set(PAIRINGS.map((p) => p.role));
  const surfaces = new Set(PAIRINGS.flatMap((p) => p.against));
  for (const { path, value } of leaves(tokens)) {
    if (path[0] !== "color" || !isColour(value)) continue;
    const role = path.join(".");
    if (role === "color.surface.glass") continue; // translucent; text on it is measured on the surface beneath
    assert.ok(measured.has(role) || surfaces.has(role), `${role} has no contrast pairing`);
  }
});

test("the WCAG formula matches its reference points", () => {
  assert.equal(contrast("#000000", "#FFFFFF").toFixed(2), "21.00");
  assert.equal(contrast("#7D8C81", "#F7F8F4").toFixed(2), "3.31");
});

test("every type role is complete and documented", () => {
  const roles = typeRoles(tokens);
  assert.ok(roles.length > 0);
  for (const [name, r] of roles) {
    assert.ok(TYPE_USE[name], `type.${name} has no use line`);
    assert.ok(r.size >= 10 && r.size <= 72, `type.${name} size`);
    assert.ok(r.weight >= 100 && r.weight <= 900, `type.${name} weight`);
    assert.ok(r.width >= 62 && r.width <= 125, `type.${name} width outside the font's axis`);
    // The wordmark is lettering, not text; its light half is the one exception, listed in the profile.
    if (r.size < 18 && name !== "wordmarkLight") assert.ok(r.weight >= 380, `type.${name}: weights under 380 only at 18 px or larger`);
    if (r.size < 12) assert.ok(r.uppercase || r.family === "mono", `type.${name}: below 12 px only for uppercase or mono roles`);
  }
});

test("the profile names every token group and every layout token", () => {
  const profile = readFileSync(PROFILE_PATH, "utf8");
  for (const { path } of leaves(tokens)) {
    if (path[0] === "layout") assert.ok(profile.includes(`\`layout.${path[1]}\``), `layout.${path[1]} not in the profile`);
  }
  for (const heading of ["Design intent", "Colour", "Type", "Grid and layout", "Motion", "Mark, signer glyph and app icon", "Binding craft rules"]) {
    assert.ok(profile.includes(heading), heading);
  }
});

test("hold-to-confirm and touch targets meet the plan", () => {
  assert.ok(Number(at(tokens, ["motion", "holdToConfirmMs"])) >= 1000);
  assert.ok(Number(at(tokens, ["motion", "holdToConfirmFlaggedMs"])) > Number(at(tokens, ["motion", "holdToConfirmMs"])));
  assert.ok(Number(at(tokens, ["layout", "touchTarget"])) >= 48);
  assert.ok(Number(at(tokens, ["layout", "touchTargetIos"])) >= 44);
  assert.ok(Number(at(tokens, ["layout", "controlHeight"])) >= 48);
  assert.ok(Number(at(tokens, ["motion", "pressMs"])) <= 150);
});

test("fonts ship with their licences", () => {
  for (const f of ["Archivo.woff2", "Archivo.ttf", "MartianMono.woff2", "MartianMono.ttf", "OFL-Archivo.txt", "OFL-MartianMono.txt"]) {
    assert.ok(readFileSync(`${PACKAGE_ROOT}fonts/${f}`).length > 0, f);
  }
  for (const f of ["OFL-Archivo.txt", "OFL-MartianMono.txt"]) {
    const text = readFileSync(`${PACKAGE_ROOT}fonts/${f}`, "utf8");
    assert.match(text, /SIL Open Font License, Version 1\.1/);
    // The copyright header names no Reserved Font Name, so a subset may keep the family name.
    const header = text.slice(0, text.indexOf("This Font Software is licensed"));
    assert.doesNotMatch(header, /Reserved Font Name/);
  }
});
