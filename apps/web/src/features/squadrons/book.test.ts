import { test } from "node:test";
import assert from "node:assert/strict";
import { addSquadron, archiveSquadron, emptyBook, markPendingSquadron, openSquadron, parseBook, parseSquadronInput, renameSquadron, restoreSquadron, roster, seedBook, serializeBook, squadronLink } from "./book.ts";

const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";

test("the first list becomes the roster and later lists do not change it", () => {
  const seeded = seedBook(emptyBook(), [A]);
  assert.deepEqual(roster(seeded, [A, B]).active, [A]);
  assert.equal(seedBook(seeded, [B]), seeded);
});

test("before the first list the roster shows what the provider lists", () => {
  assert.deepEqual(roster(emptyBook(), [A, B]).active, [A, B]);
});

test("archive moves a squadron to the archived group and restore brings it back", () => {
  let b = seedBook(emptyBook(), [A, B]);
  b = archiveSquadron(b, A);
  assert.deepEqual(roster(b, []), { active: [B], archived: [A] });
  b = restoreSquadron(b, A);
  assert.deepEqual(roster(b, []), { active: [A, B], archived: [] });
});

test("adding an archived squadron restores it; adding twice keeps one", () => {
  let b = addSquadron(archiveSquadron(seedBook(emptyBook(), [A]), A), A);
  b = addSquadron(b, A);
  assert.deepEqual(roster(b, []), { active: [A], archived: [] });
});

test("rename trims, caps at 40 characters and clears on empty", () => {
  let b = renameSquadron(emptyBook(), A, "  Halyard Treasury  ");
  assert.equal(b.names[A], "Halyard Treasury");
  b = renameSquadron(b, A, "x".repeat(60));
  assert.equal(b.names[A]?.length, 40);
  b = renameSquadron(b, A, "   ");
  assert.equal(b.names[A], undefined);
});

test("the book survives storage and drops what is not an address", () => {
  const b = openSquadron(renameSquadron(addSquadron(emptyBook(), A), A, "Crew"), A);
  assert.deepEqual(parseBook(serializeBook(b)), b);
  const dirty = parseBook(JSON.stringify({ added: [A, "nope", 5], names: { [A]: "Ok", nope: "x" }, current: "nope" }));
  assert.deepEqual(dirty.added, [A]);
  assert.deepEqual(dirty.names, { [A]: "Ok" });
  assert.equal(dirty.current, null);
  assert.deepEqual(parseBook("{not json"), emptyBook());
});

test("an address, a link or an app link reads as a squadron; anything else does not", () => {
  assert.deepEqual(parseSquadronInput(` ${A} `), { ok: true, multisig: A });
  assert.deepEqual(parseSquadronInput(`https://os.example/s/${A}`), { ok: true, multisig: A });
  assert.deepEqual(parseSquadronInput(`https://os.example/s/${A}/p/12`), { ok: true, multisig: A });
  assert.deepEqual(parseSquadronInput(`opensquadron://s/${A}/p/3`), { ok: true, multisig: A });
  assert.deepEqual(parseSquadronInput("https://os.example/other"), { ok: false });
  assert.deepEqual(parseSquadronInput("hello"), { ok: false });
  assert.deepEqual(parseSquadronInput(""), { ok: false });
});

test("the QR link is the https form", () => {
  assert.equal(squadronLink("https://os.example", A), `https://os.example/s/${A}`);
});

const C = "Bg2DdGDoQKbWwguu9qLs8qPDhm7mvgoM9Wn68noBWgim";
const SIG = "3dX4VsDo3Eke4aRamp6XKwaF224WjM7snQYkaDfozDiuMv63v9fNDnqzpKcXDPBzhpLrzBjJm2iFVWmu4MJwrSQe";

test("an empty list never fixes the roster: a wallet connected afterwards still fills it", () => {
  const before = seedBook(emptyBook(), []);
  assert.equal(before.seeded, false);
  assert.deepEqual(roster(seedBook(before, [A, B]), []).active, [A, B]);
  // A book an earlier build fixed from an empty list fills from the first list that finds something.
  const fixedEmpty = parseBook(JSON.stringify({ version: 1, seeded: true, added: [], archived: [], names: {}, current: null }));
  assert.deepEqual(roster(fixedEmpty, [A]).active, [A]);
  assert.deepEqual(roster(seedBook(fixedEmpty, [A]), []).active, [A]);
});

test("a squadron created or added on a new device merges with the squadrons later found for the key", () => {
  let b = markPendingSquadron(emptyBook(), C, SIG);
  assert.deepEqual(roster(b, [A, B]).active, [C, A, B]);
  b = seedBook(b, [A, B]);
  assert.deepEqual(roster(b, []).active, [C, A, B]);
  // Once the roster holds something, later lists only feed "Find with my key".
  const later = "So11111111111111111111111111111111111111112";
  assert.deepEqual(roster(seedBook(b, [later]), [later]).active, [C, A, B]);
  assert.deepEqual(roster(seedBook(addSquadron(emptyBook(), A), [B]), []).active, [A, B]);
});

test("links with a username or password are rejected", () => {
  assert.deepEqual(parseSquadronInput(`https://user@host.example/s/${A}`), { ok: false });
  assert.deepEqual(parseSquadronInput(`opensquadron://user@s/${A}`), { ok: false });
});

test("trusted public proposal links preserve all 64 index bits without accepting an action", () => {
  const root = "https://app.opensquadron.com/s/" + A;
  for (const slug of ["p", "proposals"]) {
    for (const index of ["1", "6", "18446744073709551615"]) {
      assert.deepEqual(parseSquadronInput(root + "/" + slug + "/" + index), { ok: true, multisig: A, proposal: index });
    }
    for (const tail of ["0", "06", "-1", "18446744073709551616", "2#params", "6?approve=true", "%36", "6/sign", "6/execute", "1/../2"]) {
      assert.deepEqual(parseSquadronInput(root + "/" + slug + "/" + tail), { ok: false }, tail);
    }
  }
  for (const source of ["http://app.opensquadron.com", "https://user@app.opensquadron.com", "https://app.opensquadron.com.example", "https://app.opensquadron.com:444"]) {
    assert.deepEqual(parseSquadronInput(source + "/s/" + A + "/proposals/6"), { ok: false });
  }
});
