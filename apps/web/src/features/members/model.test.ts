import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../../data/fixture/index.ts";
import { amountText, canPropose, initialsOf, limitRows, memberRows, policy, settings, timeLockText, transactionIndex, vicCaption, vicMembers } from "./model.ts";

const NBSP = "\u00a0";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";

const snapshot = () => createFixtureData().snapshot;

test("transaction index preserves the full on-chain counter even when all transactions are stale", () => {
  for (const current of ["0", "1", "9007199254740993", "18446744073709551615"]) {
    assert.equal(transactionIndex({ transactionIndex: current, staleTransactionIndex: current }), current);
  }
  assert.equal(transactionIndex({ transactionIndex: "57", staleTransactionIndex: "18" }), "57");
});

test("an inconsistent or malformed snapshot has no usable transaction index", () => {
  for (const bad of ["", " 0", "01", "-1", "1.0", "1e9", "18446744073709551616", undefined, null, 1]) {
    assert.equal(transactionIndex({ transactionIndex: bad as string, staleTransactionIndex: "0" }), null);
    assert.equal(transactionIndex({ transactionIndex: "3", staleTransactionIndex: bad as string }), null);
  }
  assert.equal(transactionIndex({ transactionIndex: "9", staleTransactionIndex: "10" }), null);
  assert.equal(transactionIndex({ transactionIndex: "9007199254740992", staleTransactionIndex: "9007199254740993" }), null);
});

test("member rows carry exactly the permissions the chain stores, in the spec's words", () => {
  const rows = memberRows(snapshot(), CONTROLLER);
  const director = rows.find((r) => r.key === DIRECTOR)!;
  assert.deepEqual(director.chips.map((c) => [c.word, c.on]), [["Propose", false], ["Vote", true], ["Execute", true]]);
  const controller = rows.find((r) => r.key === CONTROLLER)!;
  assert.equal(controller.you, true);
  assert.equal(rows.filter((r) => r.you).length, 1);
});

test("the agent row reads Propose on, Vote and Execute off, with the agent line", () => {
  const agent = memberRows(snapshot(), null).find((r) => r.key === AGENT)!;
  assert.equal(agent.kind, "agent");
  assert.deepEqual(agent.chips.map((c) => [c.id, c.on]), [["propose", true], ["vote", false], ["execute", false]]);
  assert.equal(agent.agentLine, true);
});

test("the agent line is only said when it is true", () => {
  const s = snapshot();
  const agent = s.members.find((m) => m.key === AGENT)!;
  agent.vote = true;
  const row = memberRows(s, null).find((r) => r.key === AGENT)!;
  assert.equal(row.chips.find((c) => c.id === "vote")!.on, true, "the chain's permission is shown, not hidden");
  assert.equal(row.agentLine, false);
});

test("a member with no label reads Unlabelled and takes initials from its key", () => {
  const s = snapshot();
  delete s.members[0]!.label;
  const row = memberRows(s, null)[0]!;
  assert.equal(row.label, "Unlabelled");
  assert.equal(row.labelled, false);
  assert.equal(row.initials, s.members[0]!.key.slice(0, 2).toUpperCase());
  assert.equal(initialsOf("Treasury agent", "x"), "TA");
  assert.equal(initialsOf("Controller", "x"), "CO");
});

test("settings: threshold of voters, time lock, authority and rent collector", () => {
  const s = snapshot();
  const rows = settings(s);
  assert.deepEqual(rows.map((r) => r.id), ["threshold", "timelock", "config-authority", "rent-collector"]);
  assert.equal(rows[0]!.value, `2${NBSP}of${NBSP}3`, "the agent does not vote, so three voters");
  assert.equal(rows[1]!.value, `10${NBSP}min`);
  assert.equal(rows[2]!.value, "Member vote");
  assert.equal(rows[2]!.review, undefined);
  assert.equal(rows[3]!.value, "Vault 0", "the rent collector is vault 0's address");
});

test("settings: a config authority shows its key with the review line; no collector reads None", () => {
  const s = snapshot();
  s.configAuthority = DIRECTOR;
  s.rentCollector = null;
  const rows = settings(s);
  assert.equal(rows[2]!.key, DIRECTOR);
  assert.match(rows[2]!.review!, /change the threshold without a vote/);
  assert.equal(rows[3]!.value, "None");
});

test("time lock text uses the units of an age", () => {
  assert.equal(timeLockText(60), `60${NBSP}s`);
  assert.equal(timeLockText(0), `0${NBSP}s`);
  assert.equal(timeLockText(90), `90${NBSP}s`);
  assert.equal(timeLockText(600), `10${NBSP}min`);
  assert.equal(timeLockText(7200), `2${NBSP}h`);
});

test("spending limits: exact amount with its unit, period words, who and where", () => {
  const [l] = limitRows(snapshot());
  assert.equal(l!.amount, `5,000.00${NBSP}USDC`);
  assert.equal(l!.period, "every 30 days");
  assert.deepEqual(l!.members.map((m) => m.label), ["Treasurer"]);
  assert.equal(l!.destinations.length, 1);
  assert.equal(amountText("SOL", "2500000000"), `2.5000${NBSP}SOL`);
  assert.equal(amountText("So1111111111111111111111111111111111111111", "5"), "5 base units of So11…1111", "an unknown mint keeps its raw amount");
});

test("limit amounts never round and distinguish the wrapped mint", () => {
  assert.equal(amountText("SOL", "1"), `0.000000001${NBSP}SOL`);
  assert.equal(amountText("So11111111111111111111111111111111111111112", "1"), `0.000000001${NBSP}WSOL`);
  assert.equal(amountText("SOL", "18446744073709551615"), `18,446,744,073.709551615${NBSP}SOL`);
});

test("an agent and a watched member never get the human change action", () => {
  const s = snapshot();
  assert.equal(canPropose(s, CONTROLLER, true), true);
  for (const key of [null, AGENT, DIRECTOR]) assert.equal(canPropose(s, key, true), false);
  assert.equal(canPropose(s, CONTROLLER, false), false);
  s.configAuthority = DIRECTOR;
  assert.equal(canPropose(s, CONTROLLER, true), false);
});

test("rejection and recovery counts exclude non-voters", () => {
  const s = snapshot();
  const rules = policy(s);
  assert.equal(rules.voters, 3);
  assert.equal(rules.spares, 1);
  assert.equal(rules.reject, 2);
  s.threshold = 3;
  assert.equal(policy(s).reject, 1);
  assert.match(policy(s).review.join(" "), /Losing one/);
  s.threshold = 1;
  assert.equal(policy(s).reject, 3);
  assert.match(policy(s).review.join(" "), /approve a proposal alone/);
});

test("formation lists only voting members, marks the viewer as You, and formats the wait caption", () => {
  const vic = vicMembers(snapshot(), CONTROLLER);
  assert.equal(vic.length, 3, "the agent does not vote and is left out of the voting formation");
  assert.deepEqual(
    vic.map((v) => [v.label, v.you]),
    [
      ["Treasurer", false],
      ["You", true],
      ["Director", false],
    ],
  );
  assert.equal(vicCaption(60), `60${NBSP}s wait after approval`);
  assert.equal(vicCaption(600), `10${NBSP}min wait after approval`);
  assert.equal(vicCaption(0), undefined);
});
