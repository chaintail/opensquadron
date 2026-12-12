import assert from "node:assert/strict";
import { test } from "node:test";
import { addEntry, ADDRESS_BOOK_KEY, LABEL_MAX, MAX_CONTACTS, MAX_FILE_BYTES, mergeBook, parseBook, removeEntry, renameEntry, scopedKey, searchEntries, serializeBook, storedEntries } from "./book.ts";
import type { Entry } from "./book.ts";

const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const C = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function must(c: ReturnType<typeof addEntry>): Entry[] {
  assert.equal(c.ok, true);
  return c.ok ? c.entries : [];
}

test("nothing saved is an empty list; unreadable text is null, not an empty list", () => {
  assert.deepEqual(parseBook(null), []);
  assert.deepEqual(parseBook("  "), []);
  assert.equal(parseBook("{not json"), null);
  assert.equal(parseBook('{"label":"x"}'), null);
});

test("rows that are not a label and a key are left out", () => {
  const text = JSON.stringify([{ label: "Ok", address: A }, { label: "", address: B }, { label: "Bad key", address: "nope" }, 7, { label: "x".repeat(LABEL_MAX + 1), address: C }]);
  assert.deepEqual(parseBook(text), [{ label: "Ok", address: A }]);
});

test("the shape Send reads is what is saved", () => {
  const entries = must(addEntry([], { label: "Payroll", address: A }));
  assert.deepEqual(JSON.parse(serializeBook(entries)), [{ label: "Payroll", address: A }]);
});

test("adding trims and collapses the label, sorts by label, and keeps the whole address", () => {
  let e = must(addEntry([], { label: "  Zed   shop ", address: ` ${A} ` }));
  e = must(addEntry(e, { label: "acme", address: B }));
  assert.deepEqual(e.map((x) => x.label), ["acme", "Zed shop"]);
  assert.equal(e[1]!.address, A);
});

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

test("remove drops only that key", () => {
  const e = must(addEntry(must(addEntry([], { label: "Acme", address: A })), { label: "Beta", address: B }));
  assert.deepEqual(removeEntry(e, A).map((x) => x.address), [B]);
});

test("export then import into an empty book gives the same list", () => {
  const e = must(addEntry(must(addEntry([], { label: "Acme", address: A })), { label: "Beta", address: B }));
  const merged = mergeBook([], serializeBook(e));
  assert.deepEqual(merged, { entries: e, added: 2, skipped: 0 });
});

test("import leaves what is saved alone and counts what it skipped", () => {
  const saved = must(addEntry([], { label: "Acme", address: A }));
  const text = JSON.stringify([{ label: "Other name", address: A }, { label: "acme", address: B }, { label: "New", address: C }, { label: "Bad", address: "x" }, null]);
  const merged = mergeBook(saved, text)!;
  assert.equal(merged.added, 1);
  assert.equal(merged.skipped, 4);
  assert.equal(merged.entries.find((x) => x.address === A)?.label, "Acme");
});

test("import of text that is not a list is refused", () => {
  assert.equal(mergeBook([], "hello"), null);
  assert.equal(mergeBook([], '{"a":1}'), null);
});

test("the list is read in label order, whatever order it was saved in", () => {
  const text = JSON.stringify([{ label: "Payroll", address: A }, { label: "Landlord", address: B }]);
  assert.deepEqual(parseBook(text)!.map((e) => e.label), ["Landlord", "Payroll"]);
});

test("the strict scoped reader finds every saved entry with its label", () => {
  const e = must(addEntry(must(addEntry([], { label: "Acme", address: A })), { label: "Beta", address: B }));
  assert.deepEqual(storedEntries(serializeBook(e))!.map((c) => [c.label, c.address]), [["Acme", A], ["Beta", B]]);
});

test("network, identity mode, wallet and an anonymous list have independent keys", () => {
  const keys = ["mainnet-beta", "devnet"].flatMap((network) => [
    scopedKey(network, { mode: "none" }),
    scopedKey(network, { mode: "watch", key: A }),
    scopedKey(network, { mode: "wallet", key: A }),
    scopedKey(network, { mode: "wallet", key: B }),
  ]);
  assert.equal(new Set(keys).size, 8);
  assert.ok(!keys.includes(ADDRESS_BOOK_KEY));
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

test("file and row bounds reject oversized input without a partial merge", () => {
  const saved = [{ label: "Saved", address: A }];
  assert.equal(mergeBook(saved, "[]".padEnd(MAX_FILE_BYTES + 1)), null);
  assert.equal(mergeBook(saved, JSON.stringify(Array(MAX_CONTACTS + 1).fill({ label: "Duplicate", address: B }))), null);
  assert.deepEqual(saved, [{ label: "Saved", address: A }]);
});

test("search is case-insensitive for labels and case-sensitive for addresses", () => {
  const entries = [{ label: "Café", address: A }, { label: "Payroll", address: B }];
  assert.deepEqual(searchEntries(entries, "  PaYRO  "), [entries[1]]);
  assert.deepEqual(searchEntries(entries, "7xKX"), [entries[0]]);
  assert.deepEqual(searchEntries(entries, "7Xkx"), []);
  assert.deepEqual(searchEntries(entries, "Cafe\u0301"), [entries[0]]);
});
