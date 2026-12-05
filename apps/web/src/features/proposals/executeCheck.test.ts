/**
 * The S10 execute check on the local chain: the signing engine's fresh read and real execute build
 * decide the check, and dockState turns it into the Execute button (QA-03a MEDIUM-2).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIXTURE_OBSERVED_AT } from "../../data/fixture/index.ts";
import { createSignEngine } from "../sign/engine.ts";
import { LocalChain } from "../sign/fixture/chain.ts";
import type { LocalScenario } from "../sign/fixture/chain.ts";
import { relocatedData } from "../sign/fixture/world.ts";
import { checkExecute, FAILED_RECHECK_MS, LOCKED_RECHECK_MS, MAX_RECHECKS, recheckIn, SLOW_RECHECK_MS } from "./executeCheck.ts";
import { dockState } from "./model.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function setup(scenario: LocalScenario = {}) {
  const data = relocatedData();
  let t = 1_000_000;
  const chain = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: FIXTURE_OBSERVED_AT, now: () => t, scenario: () => scenario });
  const engine = createSignEngine({ rpc: chain, decode: chain.decode, readers: chain.readers(), now: () => t });
  return { data, engine, advance: (ms: number) => void (t += ms), multisig: data.snapshot.multisig };
}

test("a live approved, unlocked proposal gets Execute once the device's execute check passes", async () => {
  const { data, engine, advance, multisig } = setup();
  advance(400_000);
  const five = data.proposals.find((p) => p.index === "5")!;
  const unchecked = { ...five, executeCheck: undefined, executableAt: FIXTURE_OBSERVED_AT };
  const viewer = { key: CONTROLLER, canSign: true };
  const now = FIXTURE_OBSERVED_AT + 1000;
  const before = dockState(unchecked, data.snapshot, viewer, now);
  assert.deepEqual(before, { kind: "ready", canExecute: false, canCancel: true });
  const check = await checkExecute(engine, multisig, "5", CONTROLLER);
  assert.deepEqual(check, { scope: "execute", verdict: "confirmed", diffs: [] });
  assert.deepEqual(dockState({ ...unchecked, executeCheck: check }, data.snapshot, viewer, now), { kind: "ready", canExecute: true, canCancel: true });
});

test("a failing execute, an endpoint disagreement and an unapproved proposal keep Execute closed", async () => {
  const failing = setup({ executeFails: true });
  failing.advance(400_000);
  const failed = await checkExecute(failing.engine, failing.multisig, "5", CONTROLLER);
  assert.equal(failed.verdict, "contradicted");
  assert.ok(failed.error);

  const split = setup({ mismatch: true });
  split.advance(400_000);
  const disagree = await checkExecute(split.engine, split.multisig, "5", CONTROLLER);
  assert.deepEqual(disagree, { scope: "execute", verdict: "unconfirmed", error: "The two RPC endpoints disagree.", diffs: [] });

  const early = setup();
  const locked = await checkExecute(early.engine, early.multisig, "6", CONTROLLER);
  assert.notEqual(locked.verdict, "confirmed");
});

test("a check that is still locked or failed runs again, and Execute opens only when a later check is confirmed (fix review R3)", async () => {
  const { data, engine, advance, multisig } = setup();
  const five = data.proposals.find((p) => p.index === "5")!;
  const unchecked = { ...five, executeCheck: undefined, executableAt: FIXTURE_OBSERVED_AT };
  const viewer = { key: CONTROLLER, canSign: true };
  const now = FIXTURE_OBSERVED_AT + 1000;
  // The local countdown has ended; the chain Clock has not reached the release yet.
  const first = await checkExecute(engine, multisig, "5", CONTROLLER);
  assert.deepEqual(first, { scope: "execute", verdict: "unconfirmed", reason: "locked", diffs: [] });
  assert.deepEqual(dockState({ ...unchecked, executeCheck: first }, data.snapshot, viewer, now), { kind: "ready", canExecute: false, canCancel: true });
  assert.equal(recheckIn(first, 0), LOCKED_RECHECK_MS);
  advance(400_000);
  const again = await checkExecute(engine, multisig, "5", CONTROLLER);
  assert.equal(again.verdict, "confirmed");
  assert.equal(recheckIn(again, 1), null);
  assert.deepEqual(dockState({ ...unchecked, executeCheck: again }, data.snapshot, viewer, now), { kind: "ready", canExecute: true, canCancel: true });

  const split = setup({ mismatch: true });
  split.advance(400_000);
  const disagree = await checkExecute(split.engine, split.multisig, "5", CONTROLLER);
  assert.equal(recheckIn(disagree, 0), FAILED_RECHECK_MS);
  // Bounded: after the fast rechecks an unconfirmed check runs at the slow rate, never faster.
  assert.equal(recheckIn(disagree, MAX_RECHECKS), SLOW_RECHECK_MS);
  assert.equal(recheckIn(first, MAX_RECHECKS), SLOW_RECHECK_MS);
  // A contradicted simulation is an answer, not a transient failure.
  const failing = setup({ executeFails: true });
  failing.advance(400_000);
  assert.equal(recheckIn(await checkExecute(failing.engine, failing.multisig, "5", CONTROLLER), 0), null);
});
