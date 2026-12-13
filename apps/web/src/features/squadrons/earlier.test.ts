import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addSquadron, archiveSquadron, bookKey, BOOK_KEY, emptyBook, LEGACY_BOOK_KEY,
  markPendingSquadron, openSquadron, renameSquadron, roster, serializeBook,
} from "./book.ts";
import { copyEarlier, earlierSquadrons, eligibleEarlier } from "./earlier.ts";

const first = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const second = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const listed = renameSquadron(addSquadron(emptyBook(), first), first, "Treasury");
const legacy = openSquadron(archiveSquadron(markPendingSquadron(listed, second, "2".repeat(64), 10), second), second);

test("the previous list can never serve as either network's live key", () => {
  assert.equal(LEGACY_BOOK_KEY, "opensquadron.squadrons.v1");
  assert.equal(bookKey("mainnet-beta"), BOOK_KEY);
  assert.equal(new Set([LEGACY_BOOK_KEY, bookKey("mainnet-beta"), bookKey("devnet")]).size, 3);
});

test("one reviewed address keeps its name or archive flag without copying old selections, discovery or receipts", () => {
  const source = serializeBook({ ...legacy, seeded: true });
  const entries = earlierSquadrons(source);
  assert.deepEqual(entries, [
    { multisig: first, name: "Treasury", archived: false },
    { multisig: second, name: undefined, archived: true },
  ]);
  assert.deepEqual(copyEarlier(emptyBook(), entries[0]!), listed);
  const archived = copyEarlier(emptyBook(), entries[1]!);
  assert.deepEqual(archived, archiveSquadron(addSquadron(emptyBook(), second), second));
  assert.deepEqual(roster(archived, [first]), { active: [first], archived: [second] });
  assert.equal(archived.pending, undefined);
  assert.equal(archived.current, null);
});

test("copy preserves a newer name, saved, archived or pending record and the selected squadron", () => {
  const entry = earlierSquadrons(serializeBook(listed))[0]!;
  for (const newer of [
    renameSquadron(emptyBook(), first, "Renamed"), addSquadron(emptyBook(), first), archiveSquadron(emptyBook(), first),
    { ...emptyBook(), pending: { [first]: { signature: "3".repeat(64), createdAt: 123 } } },
  ]) {
    assert.equal(eligibleEarlier(newer, first), false);
    assert.equal(copyEarlier(newer, entry), newer);
  }
  const current = openSquadron(markPendingSquadron(emptyBook(), second, "3".repeat(64), 123), second);
  const merged = copyEarlier(current, entry);
  assert.equal(merged.current, second);
  assert.deepEqual(merged.pending, current.pending);
});

test("discard malformed data and future formats without inventing an address from an old selection", () => {
  for (const raw of [null, "null", "{}", "bad", JSON.stringify({ ...legacy, version: 2 }),
    JSON.stringify({ current: first, pending: legacy.pending, added: ["no", null] })]) {
    assert.deepEqual(earlierSquadrons(raw), []);
  }
  const entries = earlierSquadrons(JSON.stringify({ added: [first, first], names: { [first]: "spoof\u202eaddress" } }));
  assert.deepEqual(entries, [{ multisig: first, name: undefined, archived: false }]);
});
