import assert from "node:assert/strict";
import test from "node:test";
import { defaultForm, createArgs, healthOf, importMembers, lockOf, membersOf, newRow, readRow, shownPayload } from "./model.ts";
import type { Form } from "./model.ts";

const YOU = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "Gn6LJHaxqYXaW61VYQpARuJ8zUA5JBYXsdmcVmZQpmV3";
const C = "EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH";
const OFF_CURVE = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function three(): Form {
  const f = defaultForm();
  return { ...f, rows: [{ ...newRow(1), key: B }, { ...newRow(2), key: C }], nextId: 3 };
}

test("wallet signers exclude off-curve keys, zero, hidden characters and repeated or ambiguous addresses", () => {
  for (const key of [OFF_CURVE, "  ", "1".repeat(32), B.slice(0, 15) + " " + B.slice(15), "\u200b" + B, B + C, " \t" + YOU + "\n", "a".repeat(2048)]) {
    const form = { ...defaultForm(), rows: [{ ...newRow(1), key }] };
    assert.equal(createArgs(form, YOU), null);
  }
  assert.equal(createArgs(defaultForm(), OFF_CURVE), null);
  const imported = importMembers(defaultForm(), YOU, `  ${B}\r\n${C}\n`);
  assert.ok(imported.ok);
  assert.deepEqual(createArgs(imported.form, YOU), createArgs(three(), YOU));
});

test("list import fills an existing row without changing its permissions and rejects the entire list on errors", () => {
  const f = defaultForm();
  f.rows[0]!.execute = false;
  const added = importMembers(f, YOU, [B, C].join(", "));
  assert.ok(added.ok);
  assert.deepEqual(added.form.rows.map((m) => m.execute), [false, true]);
  for (const input of [B + "," + B, B + "," + YOU, " ", "a".repeat(1025), B + "\n\n" + C, B + " " + C, B + "\n" + OFF_CURVE]) {
    assert.equal(importMembers(f, YOU, input).ok, false);
  }
  assert.equal(f.rows[0]!.key, "");
  assert.equal(importMembers(added.form, YOU, C).ok, false);
});

test("ambiguous or out of range lock values cannot reach the builder", () => {
  for (const text of ["01", " 0", "1.5", "-2", "3e5", "0x10", "30000000", "7776001", "0000000", "0\n", ""]) {
    const custom: Form = { ...three(), lock: "custom", customSeconds: text };
    assert.equal(lockOf(custom).ok, false);
    assert.equal(createArgs(custom, YOU), null);
    assert.equal(healthOf(custom, YOU, 0)[0]?.mark, "stop");
  }
  assert.equal(createArgs({ ...three(), lock: "custom", customSeconds: "7776000" }, YOU)?.timeLockSec, 7_776_000);
});

test("a reduced voter pool, an unfinished row, a member without permissions and a missing role all stop creation", () => {
  const f = three();
  for (const threshold of [0, 1.5, 4, NaN]) assert.equal(createArgs({ ...f, threshold }, YOU), null);
  assert.equal(createArgs({ ...f, rows: [...f.rows, newRow(3)] }, YOU), null);
  assert.equal(createArgs({ ...f, you: { propose: false, vote: false, execute: false } }, YOU), null);
  f.rows[1]!.vote = false;
  assert.equal(createArgs({ ...f, threshold: 3 }, YOU), null);
  assert.equal(healthOf({ ...f, threshold: 3 }, YOU, 0)[1]?.mark, "stop");
  f.you.propose = false;
  f.rows.forEach((m) => { m.propose = false; });
  assert.equal(createArgs(f, YOU), null);
  assert.equal(healthOf(f, YOU, 0)[1]?.mark, "stop");
});

test("rows: bad addresses and repeats are told apart and left out of the members", () => {
  const f: Form = { ...defaultForm(), rows: [{ ...newRow(1), key: "nope" }, { ...newRow(2), key: YOU }, { ...newRow(3), key: B }, { ...newRow(4), key: B }], nextId: 5 };
  // The first holder of a key is the member; a later row with the same key is the repeat.
  assert.deepEqual(f.rows.map((r) => readRow(f, r, YOU).kind), ["bad", "duplicate", "ok", "duplicate"]);
  assert.deepEqual(membersOf(f, YOU).map((m) => m.key), [YOU, B]);
});

test("the shown payload is the Borsh arguments without the memo", () => {
  const f = three();
  const args = createArgs(f, YOU)!;
  const bytes = shownPayload(args, "11111111111111111111111111111111");
  // none (1) + threshold (2) + vec length (4) + 3 members of 33 + lock (4) + some collector (33)
  assert.equal(bytes.length, 1 + 2 + 4 + 3 * 33 + 4 + 33);
  assert.deepEqual([...bytes.subarray(0, 3)], [0, 2, 0]);
  const none = shownPayload({ ...args, rentCollector: null }, "11111111111111111111111111111111");
  assert.equal(none.length, 1 + 2 + 4 + 3 * 33 + 4 + 1);
  assert.deepEqual([...bytes.subarray(7 + 99, 7 + 99 + 4)], [0x10, 0x0e, 0, 0]);
});
