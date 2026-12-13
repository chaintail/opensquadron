import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../../data/fixture/index.ts";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import { blankDraft, chosenMint, PERIODS, rawUnits, recipients, terms, windowNote } from "./model.ts";

const { snapshot } = createFixtureData();
const [a, b] = snapshot.members.filter((m) => m.kind === "human").map((m) => m.key) as [string, string];
const agent = snapshot.members.find((m) => m.kind === "agent")!.key;
const outsider = snapshot.vaults[0]!.address;
const draft = { ...blankDraft(snapshot), amount: "0.000000001", members: [a], destinations: b };
const native = { mint: "SOL", decimals: 9 };

test("native lamports and SPL base units stay exact through the u64 maximum", () => {
  for (const [display, decimals, raw] of [
    ["0.000000001", 9, "1"], ["0.000001", 6, "1"], ["1.299", 6, "1299000"],
    ["18446744073.709551615", 9, "18446744073709551615"], ["18446744073709551615", 0, "18446744073709551615"],
    ["0." + "0".repeat(254) + "1", 255, "1"],
  ] as const) assert.deepEqual(rawUnits(display, decimals), { ok: true, value: raw });
});

test("no coercion, rounding or overflow in an authorization", () => {
  for (const value of ["", "1e9", "1,000", ".3", "3.", "-1", "1.0000000", "01", "0", "0.00", "18446744073709.551616"]) {
    assert.equal(rawUnits(value, 6).ok, false, value);
  }
  for (const decimals of [-1, 0, 1.5, 256, NaN]) assert.equal(rawUnits("0.1", decimals).ok, false);
});

test("any address requires an explicit selection, with no silent widening", () => {
  assert.equal(recipients(blankDraft(snapshot)).ok, false);
  for (const destinations of ["  ", "bad", "11111111111111111111111111111111", a + "\n " + a, a + " " + b]) {
    assert.equal(recipients({ ...draft, destinations }).ok, false);
  }
  assert.deepEqual(recipients({ ...draft, destinations: a + "\r\n " + b }), { ok: true, value: [a, b] });
  assert.deepEqual(recipients({ ...draft, unrestricted: true }), { ok: true, value: [] });
});

test("only current human members can be granted access in a known vault", () => {
  for (const members of [[], [a, a], [a, agent], [outsider]]) assert.equal(terms({ ...draft, members }, snapshot, native).ok, false);
  assert.equal(terms({ ...draft, vaultIndex: 251 }, snapshot, native).ok, false);
  assert.equal(terms(draft, { ...snapshot, vaults: [] }, native).ok, false);
  assert.equal(terms(draft, { ...snapshot, members: [] }, native).ok, false);
});

test("a SOL grant covers one explicit receiver and one non-resetting cap by default", () => {
  assert.deepEqual(terms(draft, snapshot, native), {
    ok: true, value: { vaultIndex: snapshot.vaults[0]!.index, mint: "SOL", amount: "1", period: "oneTime", members: [a], destinations: [b] },
  });
});

test("custom and wrapped mint selections require matching verified precision", () => {
  const custom = { ...draft, mint: "custom", amount: "1.99", custom: " " + VERIFIED_USDC_MINT + " " };
  assert.equal(chosenMint(custom), VERIFIED_USDC_MINT);
  assert.equal(chosenMint({ ...custom, custom: "SOL" }), null);
  assert.equal(chosenMint({ ...custom, custom: "11111111111111111111111111111111" }), null);
  for (const precision of [null, native, { mint: VERIFIED_USDC_MINT, decimals: 9 }]) assert.equal(terms(custom, snapshot, precision).ok, false);
  assert.equal(terms(custom, snapshot, { mint: VERIFIED_USDC_MINT, decimals: 6 }).ok, true);
  const wrapped = { ...draft, mint: WRAPPED_SOL_MINT };
  assert.equal(terms(wrapped, snapshot, native).ok, false);
  const result = terms(wrapped, snapshot, { mint: WRAPPED_SOL_MINT, decimals: 9 });
  assert.ok(result.ok);
  assert.equal(result.value.mint, WRAPPED_SOL_MINT);
});

test("fixed periods in seconds distinguish 30 days from a calendar month", () => {
  assert.deepEqual(Object.values(PERIODS).map((p) => p.seconds), [0, 86400, 604800, 2592000]);
  assert.match(windowNote("month"), /2,592,000 seconds/);
  assert.match(windowNote("oneTime"), /never resets/);
});
