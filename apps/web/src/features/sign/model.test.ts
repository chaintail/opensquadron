import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecodedAction, RiskFlag } from "@opensquadron/contracts";
import type { SigningRead } from "./engine.ts";
import { ACTION_SLUG, actionFromSlug, amountOf, approveRunsNow, blockFor, CLOSED, needsAck } from "./model.ts";
import { SHEET_ACTIONS as SHEET_ACTIONS_FOR_TEST } from "./engine.ts";

const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const T0 = 1_796_385_600_000;

function readOf(over: Partial<SigningRead> = {}): SigningRead {
  return {
    kind: "read",
    endpoints: ["https://a.invalid", "https://b.invalid"],
    slot: 1,
    multisig: "M",
    index: "6",
    txKind: "vault",
    status: "active",
    stale: false,
    statusAt: T0,
    executableAt: undefined,
    threshold: 2,
    timeLockSec: 600,
    rejectCutoff: 2,
    voters: [TREASURER, CONTROLLER, DIRECTOR],
    executors: [TREASURER, CONTROLLER, DIRECTOR],
    approved: [TREASURER],
    rejected: [],
    cancelled: [],
    vaultIndex: 0,
    vault: "V",
    actions: [],
    flags: [],
    payload: new Uint8Array([1, 2, 3]),
    transactionAccount: {} as SigningRead["transactionAccount"],
    chainNow: T0,
    readAt: T0,
    ...over,
  } as SigningRead;
}

test("approve and reject are open to a voter who has not voted, closed to the agent", () => {
  assert.equal(blockFor("approve", readOf(), CONTROLLER, T0), null);
  assert.equal(blockFor("reject", readOf(), CONTROLLER, T0), null);
  assert.deepEqual(blockFor("approve", readOf(), AGENT, T0), { kind: "closed", text: CLOSED.notVoter });
  assert.equal(blockFor("approve", readOf(), TREASURER, T0)?.kind, "closed");
});

test("execute is offered only after the time lock, counted on the chain's clock", () => {
  const approved = readOf({ status: "approved", approved: [TREASURER, CONTROLLER], statusAt: T0 });
  const before = blockFor("execute", approved, CONTROLLER, T0 + 599_000);
  assert.deepEqual(before, { kind: "locked", releaseAt: T0 + 600_000 });
  assert.equal(blockFor("execute", approved, CONTROLLER, T0 + 600_000), null);
  // A device clock ahead of the chain does not unlock it early.
  const ahead = readOf({ status: "approved", approved: [TREASURER, CONTROLLER], statusAt: T0, chainNow: T0, readAt: T0 + 300_000 });
  assert.equal(blockFor("execute", ahead, CONTROLLER, T0 + 600_000)?.kind, "locked");
  assert.equal(blockFor("execute", readOf(), CONTROLLER, T0 + 900_000)?.kind, "closed");
});

test("approve and execute is offered only for time lock 0 and the last approval", () => {
  assert.equal(approveRunsNow(readOf(), CONTROLLER), false);
  assert.deepEqual(blockFor("approveAndExecute", readOf(), CONTROLLER, T0), { kind: "closed", text: CLOSED.needsLock0 });
  const zero = readOf({ timeLockSec: 0 });
  assert.equal(approveRunsNow(zero, CONTROLLER), true);
  assert.equal(blockFor("approveAndExecute", zero, CONTROLLER, T0), null);
  const first = readOf({ timeLockSec: 0, approved: [] });
  assert.equal(approveRunsNow(first, CONTROLLER), false);
  assert.deepEqual(blockFor("approveAndExecute", first, CONTROLLER, T0), { kind: "closed", text: CLOSED.notLast });
});

test("cancel needs an approved proposal and a voter", () => {
  assert.equal(blockFor("cancel", readOf(), CONTROLLER, T0)?.kind, "closed");
  assert.equal(blockFor("cancel", readOf({ status: "approved" }), CONTROLLER, T0), null);
  assert.equal(blockFor("cancel", readOf({ status: "approved" }), AGENT, T0)?.kind, "closed");
});

test("ended proposals offer nothing", () => {
  for (const status of ["executed", "rejected", "cancelled"] as const) {
    for (const action of SHEET_ACTIONS_FOR_TEST) assert.equal(blockFor(action, readOf({ status }), CONTROLLER, T0)?.kind, "closed");
  }
});

test("a danger flag asks for the acknowledgement on approve, not on reject or cancel", () => {
  const flags: RiskFlag[] = [{ code: "VAULT_TAKEOVER", severity: "danger", enforcement: "advisory", evidence: {} }];
  assert.equal(needsAck("approve", readOf({ flags })), true);
  assert.equal(needsAck("execute", readOf({ flags })), true);
  assert.equal(needsAck("reject", readOf({ flags })), false);
  assert.equal(needsAck("cancel", readOf({ flags })), false);
  assert.equal(needsAck("approve", readOf()), false);
  assert.equal(needsAck("approve", readOf(), { flags: [], simulation: { verdict: "contradicted" } as never }), true);
});

test("amounts are numerals with their unit on one line", () => {
  const close = { kind: "perp.close", venue: "jupiter", market: "SOL-PERP", side: "short", sizeUsd: "241.85" } as unknown as DecodedAction;
  assert.equal(amountOf([close]), "$241.85 short");
  assert.equal(amountOf([]), null);
});

test("each action has a route slug that reads back", () => {
  for (const [action, slug] of Object.entries(ACTION_SLUG)) assert.equal(actionFromSlug(slug), action);
  assert.equal(actionFromSlug("approve-and-execute"), "approveAndExecute");
  assert.equal(actionFromSlug("sweep"), null);
});
