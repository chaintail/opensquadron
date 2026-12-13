import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData } from "../../data/fixture/index.ts";
import { amountText, canPropose, memberRows, policy, transactionIndex } from "./model.ts";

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

test("the agent line is only said when it is true", () => {
  const s = snapshot();
  const agent = s.members.find((m) => m.key === AGENT)!;
  agent.vote = true;
  const row = memberRows(s, null).find((r) => r.key === AGENT)!;
  assert.equal(row.chips.find((c) => c.id === "vote")!.on, true, "the chain's permission is shown, not hidden");
  assert.equal(row.agentLine, false);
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

