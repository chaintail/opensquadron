import assert from "node:assert/strict";
import test from "node:test";
import { defaultForm, createArgs, healthOf, lockOf, lockText, majority, membersOf, newRow, readRow, shownPayload, summaryOf, thresholdOf, everyRoleCovered } from "./model.ts";
import type { Form } from "./model.ts";

const YOU = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "Gn6LJHaxqYXaW61VYQpARuJ8zUA5JBYXsdmcVmZQpmV3";
const C = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function three(): Form {
  const f = defaultForm();
  return { ...f, rows: [{ ...newRow(1), key: B }, { ...newRow(2), key: C }], nextId: 3 };
}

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
