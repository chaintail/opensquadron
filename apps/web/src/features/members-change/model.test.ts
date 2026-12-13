import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConfigAction, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { approvedStaying, buildActions, cleanedLimits, emptyDraft, limitsNaming, voters, withCleanup } from "./model.ts";
import type { Draft } from "./model.ts";
import { C } from "./words.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const NEW_KEY = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

const fixture = () => createFixtureData();
const snapshot = (): SquadronSnapshot => fixture().snapshot;
const draft = (o: Partial<Draft>): Draft => ({ ...emptyDraft(), ...o });

test("add: each reason it is not ready is plain, and an empty field says nothing", () => {
  const s = snapshot();
  assert.deepEqual(buildActions(draft({ kind: "add" }), s), { ok: false, message: null });
  assert.deepEqual(buildActions(draft({ kind: "add", addKey: "not a key" }), s), { ok: false, message: C.badAddress });
  assert.deepEqual(buildActions(draft({ kind: "add", addKey: CONTROLLER }), s), { ok: false, message: C.alreadyMember });
  assert.deepEqual(buildActions(draft({ kind: "add", addKey: NEW_KEY, addPropose: false, addVote: false, addExecute: false }), s), { ok: false, message: C.noPermission });
});

test("remove: a removal that leaves fewer voters than the threshold is refused with the numbers", () => {
  const s = snapshot();
  s.members = s.members.filter((m) => m.key !== DIRECTOR);
  assert.equal(voters(s.members), 2);
  const r = buildActions(draft({ kind: "remove", removeKey: TREASURER }), s);
  assert.deepEqual(r, { ok: false, message: C.tooFewVoters(2, 1) });
});

test("remove: the squadron keeps a member for each of propose, vote and execute", () => {
  const s = snapshot();
  s.threshold = 1;
  s.members = [
    { key: CONTROLLER, initiate: true, vote: true, execute: false, kind: "human" },
    { key: TREASURER, initiate: false, vote: false, execute: true, kind: "human" },
  ];
  assert.deepEqual(buildActions(draft({ kind: "remove", removeKey: TREASURER }), s), { ok: false, message: C.keepRoles });
});

test("threshold: only a different number between 1 and the voters is an action", () => {
  const s = snapshot();
  assert.equal(voters(s.members), 3);
  assert.deepEqual(buildActions(draft({ kind: "threshold", threshold: 3 }), s), { ok: true, actions: [{ op: "changeThreshold", newThreshold: 3 }] });
  assert.deepEqual(buildActions(draft({ kind: "threshold", threshold: 2 }), s), { ok: false, message: C.sameThreshold });
  assert.deepEqual(buildActions(draft({ kind: "threshold", threshold: 4 }), s), { ok: false, message: null });
  assert.deepEqual(buildActions(draft({ kind: "threshold" }), s), { ok: false, message: null });
});

test("time locks use whole seconds up to the Squads v4 maximum of 90 days", () => {
  const s = snapshot();
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "3600" }), s), { ok: true, actions: [{ op: "setTimeLock", newTimeLock: 3600 }] });
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "0" }), s), { ok: true, actions: [{ op: "setTimeLock", newTimeLock: 0 }] });
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "600" }), s), { ok: false, message: C.sameTimeLock });
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "1.5" }), s), { ok: false, message: C.badSeconds });
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "4294967296" }), s), { ok: false, message: C.badSeconds });
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "7776000" }), s), { ok: true, actions: [{ op: "setTimeLock", newTimeLock: 7_776_000 }] });
  assert.deepEqual(buildActions(draft({ kind: "timelock", timeLock: "7776001" }), s), { ok: false, message: C.badSeconds });
});

test("removing a member also removes every spending limit that names the key, once, after the entered actions", () => {
  const s = snapshot();
  const second = { ...s.spendingLimits[0]!, address: "11111111111111111111111111111113", members: [DIRECTOR, TREASURER] };
  const other = { ...s.spendingLimits[0]!, address: "11111111111111111111111111111112", members: [DIRECTOR] };
  s.spendingLimits = [s.spendingLimits[0]!, second, other];
  assert.deepEqual(limitsNaming(s, TREASURER).map((l) => l.address), [s.spendingLimits[0]!.address, second.address]);
  const shown = withCleanup([{ op: "removeMember", oldMember: TREASURER }], s);
  assert.deepEqual(shown.map((a) => (a.op === "removeSpendingLimit" ? a.spendingLimit : a.op)), ["removeMember", ...[s.spendingLimits[0]!.address, second.address].sort()]);
  assert.deepEqual(cleanedLimits(shown, s).map((l) => l.address).sort(), [s.spendingLimits[0]!.address, second.address].sort());
  // an explicit removal is not repeated
  const explicit: ConfigAction[] = [{ op: "removeMember", oldMember: TREASURER }, { op: "removeSpendingLimit", spendingLimit: second.address }];
  assert.equal(withCleanup(explicit, s).filter((a) => a.op === "removeSpendingLimit" && a.spendingLimit === second.address).length, 1);
});

test("approved proposals that stay: vault proposals waiting to run, the leaving key's approvals first", () => {
  const proposals = fixture().proposals;
  const rows = approvedStaying(proposals, CONTROLLER);
  assert.deepEqual(rows, [{ index: "5", kind: "vault", approvedByKey: true }]);
  assert.deepEqual(approvedStaying(proposals, TREASURER), [{ index: "5", kind: "vault", approvedByKey: false }]);
  const more: ProposalView[] = [{ ...proposals[4]!, index: "9" }, { ...proposals[4]!, index: "7", approved: [TREASURER] }, { ...proposals[0]!, status: "approved" }];
  assert.deepEqual(approvedStaying([...proposals, ...more], TREASURER).map((r) => [r.index, r.approvedByKey]), [["7", true], ["5", false], ["9", false]]);
});

