import assert from "node:assert/strict";
import { test } from "node:test";
import { addEntry, LABEL_MAX, mergeBook, renameEntry, searchEntries, serializeBook, storedEntries } from "./book.ts";
import type { Entry } from "./book.ts";

const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const C = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function must(c: ReturnType<typeof addEntry>): Entry[] {
  assert.equal(c.ok, true);
  return c.ok ? c.entries : [];
}

test("each problem is named", () => {
  const e = must(addEntry([], { label: "Acme", address: A }));
  const kinds = (label: string, address: string) => {
    const c = addEntry(e, { label, address });
    return c.ok ? "ok" : c.problem.kind;
  };
  assert.equal(kinds("", B), "labelEmpty");
  assert.equal(kinds("   ", B), "labelEmpty");
  assert.equal(kinds("x".repeat(LABEL_MAX + 1), B), "labelLong");
  assert.equal(kinds("Beta", "7xKXtg2CW87"), "badAddress");
  assert.equal(kinds("Beta", A), "addressTaken");
  assert.equal(kinds("ACME", B), "labelTaken");
  assert.equal(kinds("Beta", B), "ok");
});

test("rename keeps the key, refuses another key's label, and allows the same label", () => {
  const e = must(addEntry(must(addEntry([], { label: "Acme", address: A })), { label: "Beta", address: B }));
  const renamed = renameEntry(e, A, "Acme Ltd");
  assert.equal(renamed.ok && renamed.entries.find((x) => x.address === A)?.label, "Acme Ltd");
  const clash = renameEntry(e, A, "beta");
  assert.equal(clash.ok, false);
  assert.equal(renameEntry(e, A, "Acme").ok, true);
});

test("import leaves what is saved alone and counts what it skipped", () => {
  const saved = must(addEntry([], { label: "Acme", address: A }));
  const text = JSON.stringify([{ label: "Other name", address: A }, { label: "acme", address: B }, { label: "New", address: C }, { label: "Bad", address: "x" }, null]);
  const merged = mergeBook(saved, text)!;
  assert.equal(merged.added, 1);
  assert.equal(merged.skipped, 4);
  assert.equal(merged.entries.find((x) => x.address === A)?.label, "Acme");
});

test("a corrupted, partial or duplicate saved book is never silently rewritten", () => {
  const contact = { label: "Acme", address: A };
  assert.deepEqual(storedEntries(null), []);
  assert.deepEqual(storedEntries(serializeBook([contact])), [contact]);
  for (const raw of ["", "  ", "{", "{}", JSON.stringify([contact, null]), JSON.stringify([contact, contact]),
    JSON.stringify([{ ...contact, note: "unknown data" }]), JSON.stringify([{ label: " ", address: A }])])
    assert.equal(storedEntries(raw), null);
});

test("labels reject hidden characters, normalize equivalent names and cannot override a different address", () => {
  const e = must(addEntry([], { label: "Cafe\u0301", address: A }));
  assert.equal(e[0]!.label, "Café");
  assert.ok(!addEntry(e, { label: "Ｃａｆé", address: B }).ok);
  for (const label of ["Pay\u202Eroll", "Pay\u0000roll", "\u200B", "\uFEFFnew", "Pay\u2066roll"]) {
    assert.ok(!addEntry(e, { label, address: B }).ok);
    assert.ok(!renameEntry(e, A, label).ok);
  }
  assert.ok(!renameEntry(e, C, "Missing").ok);
  assert.ok(!addEntry(e, { label: "System program", address: "11111111111111111111111111111111" }).ok);
  assert.ok(!addEntry(e, { label: "Two", address: B + "\n" + C }).ok);
});

test("search is case-insensitive for labels and case-sensitive for addresses", () => {
  const entries = [{ label: "Café", address: A }, { label: "Payroll", address: B }];
  assert.deepEqual(searchEntries(entries, "  PaYRO  "), [entries[1]]);
  assert.deepEqual(searchEntries(entries, "7xKX"), [entries[0]]);
  assert.deepEqual(searchEntries(entries, "7Xkx"), []);
  assert.deepEqual(searchEntries(entries, "Cafe\u0301"), [entries[0]]);
});
