import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PACKAGE_ROOT, PROFILE_PATH, readTokens } from "../src/outputs.ts";
import { MINIMUM, OVERLAYS, PAIRINGS, TYPE_USE, measure } from "../src/generate/profile.ts";
import { THEMES, at, composite, contrast, faces, isColour, leaves, typeRoles } from "../src/model.ts";

const tokens = readTokens();

test("every text role reaches 4.5:1 and every graphic role 3:1 where it is drawn, in both palettes", () => {
  for (const theme of THEMES) {
    for (const m of measure(tokens, theme)) {
      if (m.need === "structure" || m.need === "cue") continue;
      assert.ok(m.pass, `${theme} ${m.role} ${m.value}: lowest ${m.lowest.toFixed(2)} < ${MINIMUM[m.need]}`);
    }
  }
});

test("status fills below 3:1 are listed in the profile with their measured ratio", () => {
  const profile = readFileSync(PROFILE_PATH, "utf8");
  for (const theme of THEMES) {
    for (const m of measure(tokens, theme)) {
      if (m.need === "cue" && !m.pass) assert.ok(profile.includes(`\`${m.role.replace(/^color\./, "")}\``) && profile.includes("below 3, beside its word"), `${theme} ${m.role}`);
    }
  }
});

test("every colour token has a measured pairing or is a surface", () => {
  const measured = new Set(PAIRINGS.map((p) => p.role));
  const surfaces = new Set(PAIRINGS.flatMap((p) => p.against));
  for (const { path, value } of leaves(tokens)) {
    if (path[0] !== "color" || !isColour(value)) continue;
    const role = path.join(".");
    if (OVERLAYS.includes(role)) continue; // laid over a surface; what sits on it is measured on the surface beneath
    assert.ok(measured.has(role) || surfaces.has(role), `${role} has no contrast pairing`);
  }
});

test("the WCAG formula matches its reference points", () => {
  assert.equal(contrast("#000000", "#FFFFFF").toFixed(2), "21.00");
  assert.equal(contrast("#7D8C81", "#F7F8F4").toFixed(2), "3.31");
  assert.equal(composite("rgba(255,255,255,.5)", "#000000"), "#808080");
});

test("every type role is complete and documented", () => {
  const roles = typeRoles(tokens);
  assert.ok(roles.length > 0);
  for (const [name, r] of roles) {
    assert.ok(TYPE_USE[name], `type.${name} has no use line`);
    assert.ok(r.size >= 10 && r.size <= 72, `type.${name} size`);
    assert.ok(r.weight >= 100 && r.weight <= 900, `type.${name} weight`);
    const face = faces(tokens).find((f) => f.family === r.family);
    assert.ok(face, `type.${name}: no face for ${r.family}`);
    assert.ok(r.width >= face.widthMin && r.width <= face.widthMax, `type.${name} width outside the face's axis`);
    assert.ok(face.files.some((f) => r.weight >= f.weightMin && r.weight <= f.weightMax), `type.${name}: no ${r.family} file at weight ${r.weight}`);
    // The word mark is lettering, not text; its light halves are the exception, listed in the profile.
    if (r.size < 18 && !name.startsWith("wordmark")) assert.ok(r.weight >= 380, `type.${name}: weights under 380 only at 18 px or larger`);
    if (r.size < 12) assert.ok(r.uppercase || r.family === "mono", `type.${name}: below 12 px only for uppercase or mono roles`);
  }
});

test("the profile names every token group and every layout token", () => {
  const profile = readFileSync(PROFILE_PATH, "utf8");
  for (const { path } of leaves(tokens)) {
    if (path[0] === "layout") assert.ok(profile.includes(`\`layout.${path[1]}\``), `layout.${path[1]} not in the profile`);
  }
  for (const heading of ["Design intent", "Colour", "Type", "Grid and layout", "Motion", "Mark, signer glyph and app icon", "Binding craft rules", "Loading", "Member count"]) {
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

test("fonts ship with their licences, and no modified font keeps a reserved name", () => {
  const licence: Record<string, string> = { sans: "OFL-Lato.txt", mono: "LICENSE-DejaVu.txt", brand: "OFL-Archivo.txt" };
  for (const f of faces(tokens)) {
    for (const file of f.files) for (const ext of ["woff2", "ttf"]) assert.ok(readFileSync(`${PACKAGE_ROOT}fonts/${file.base}.${ext}`).length > 0, file.base);
    const name = licence[f.family];
    assert.ok(name, f.family);
    const text = readFileSync(`${PACKAGE_ROOT}fonts/${name}`, "utf8");
    if (name.startsWith("OFL")) {
      assert.match(text, /SIL Open Font License, Version 1\.1/);
      const header = text.slice(0, text.indexOf("This Font Software is licensed"));
      for (const m of header.matchAll(/Reserved Font Name "([^"]+)"/g)) {
        assert.ok(!f.name.includes(m[1] ?? ""), `${f.name} is a subset and may not use the Reserved Font Name ${m[1]}`);
      }
    } else {
      assert.match(text, /Bitstream Vera/);
      assert.doesNotMatch(f.name, /Bitstream|Vera/);
    }
  }
});
