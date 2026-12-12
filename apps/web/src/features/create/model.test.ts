import assert from "node:assert/strict";
import test from "node:test";
import { defaultForm, createArgs, healthOf, importMembers, lockOf, lockText, majority, membersOf, newRow, readRow, shownPayload, summaryOf, thresholdOf, everyRoleCovered } from "./model.ts";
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

test("defaults: a lock above zero, Vault 0 collects rent, you plus one empty row", () => {
  const f = defaultForm();
  assert.deepEqual(lockOf(f), { ok: true, seconds: 3600 });
  assert.equal(f.rent, "vault0");
  assert.equal(f.rows.length, 1);
  assert.equal(readRow(f, f.rows[0]!, YOU).kind, "empty");
  const args = createArgs(f, YOU);
  assert.ok(args);
  assert.equal(args.timeLockSec, 3600);
  assert.equal(args.rentCollector, "vault0");
  assert.equal(args.members.length, 1);
});

test("the threshold defaults to a majority and holds inside 1 to the voters", () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(majority), [1, 2, 2, 3, 3]);
  const f = three();
  const m = membersOf(f, YOU);
  assert.equal(thresholdOf(f, m), 2);
  assert.equal(thresholdOf({ ...f, threshold: 1 }, m), 1);
  assert.equal(thresholdOf({ ...f, threshold: 9 }, m), 3);
});

test("rows: bad addresses and repeats are told apart and left out of the members", () => {
  const f: Form = { ...defaultForm(), rows: [{ ...newRow(1), key: "nope" }, { ...newRow(2), key: YOU }, { ...newRow(3), key: B }, { ...newRow(4), key: B }], nextId: 5 };
  // The first holder of a key is the member; a later row with the same key is the repeat.
  assert.deepEqual(f.rows.map((r) => readRow(f, r, YOU).kind), ["bad", "duplicate", "ok", "duplicate"]);
  assert.deepEqual(membersOf(f, YOU).map((m) => m.key), [YOU, B]);
});

test("every role must be covered", () => {
  const f = three();
  assert.equal(everyRoleCovered(membersOf(f, YOU)), true);
  assert.equal(everyRoleCovered(membersOf({ ...f, you: { propose: true, vote: true, execute: false }, rows: f.rows.map((r) => ({ ...r, execute: false })) }, YOU)), false);
});

test("lock text keeps the unit with the figure", () => {
  assert.equal(lockText(60), "1 min");
  assert.equal(lockText(3600), "1 h");
  assert.equal(lockText(86400), "24 h");
  assert.equal(lockText(90), "90 s");
  assert.equal(lockText(172800), "2 d");
  assert.deepEqual(lockOf({ ...defaultForm(), lock: "custom", customSeconds: "7776001" }), { ok: false });
  assert.deepEqual(lockOf({ ...defaultForm(), lock: "custom", customSeconds: "" }), { ok: false });
  assert.deepEqual(lockOf({ ...defaultForm(), lock: "custom", customSeconds: "0" }), { ok: true, seconds: 0 });
});

test("health: the preview follows the form, with S13's words", () => {
  const f = three();
  const pass = healthOf(f, YOU, 0);
  assert.deepEqual(pass.map((r) => r.mark), ["pass", "pass", "pass", "pass", "pass"]);
  assert.equal(pass[1]!.evidence, "2 of 3 must approve.");
  assert.equal(summaryOf(pass).text, "5 of 5 checks pass");

  const one = healthOf({ ...f, threshold: 1 }, YOU, 0);
  assert.equal(one[1]!.mark, "stop");
  assert.equal(one[1]!.evidence, "1 of 3 lets one key move funds alone.");
  assert.deepEqual(summaryOf(one), { tone: "stop", text: "1 check fails" });

  const zero = healthOf({ ...f, lock: "custom", customSeconds: "0" }, YOU, 0);
  assert.equal(zero[0]!.mark, "review");
  assert.equal(zero[0]!.evidence, "No wait between approval and execute.");
  assert.deepEqual(summaryOf(zero), { tone: "review", text: "1 check needs a look" });

  const solo = healthOf(defaultForm(), YOU, 0);
  assert.equal(solo[1]!.mark, "review");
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
