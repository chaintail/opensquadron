import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH } from "../../app/cluster.ts";
import { defaultSettings } from "../../app/settings.ts";
import type { BroadcastResult } from "../../data/live/broadcast.ts";
import { readSubmission } from "./receipt.ts";
import { clearReceipt, matchSubmission, reserveReceipt, settleReceipt } from "./settlement.ts";

const settings = { ...defaultSettings({ serverUrl: "" }), rpcPrimary: "https://test-vault-a.invalid", rpcSecondary: "https://test-vault-b.invalid" };
const key = "receipt";
const signature = "1".repeat(63) + "2";
const receipt = { signature, index: "7", lastValidBlockHeight: 81 };
const stats = { sends: 0, resendRounds: 0, resendAccepted: 0, resendErrors: 0, secondaryUnsupported: false };
const status = { signature, slot: 101, confirmationStatus: "confirmed" as const, err: null };
const outcomes = [
  { state: "confirmed", signature, status, stats },
  { state: "failed", signature, status: { ...status, err: "failed" }, err: "failed", stats },
  { state: "expired", signature, stats, blockHeight: 82 },
] as const;

function resources(t: TestContext) {
  let saved: string | null = JSON.stringify(receipt);
  const current = {
    getItem: () => saved, setItem: (_: string, text: string) => { saved = text; },
    removeItem: () => { saved = null; },
  };
  const state = { valid: true, fault: "", lookups: 0, checks: 0 };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    assert.equal(method, "getGenesisHash");
    state.checks++;
    if (url === settings.rpcSecondary && state.fault === "offline") throw new Error("Unavailable");
    const network = url === settings.rpcSecondary && state.fault === "other" ? "devnet" : "mainnet-beta";
    return Response.json({ jsonrpc: "2.0", id, result: GENESIS_HASH[network] });
  });
  const storage = { current };
  const matches = () => matchSubmission(readSubmission(key, storage), receipt);
  const settle = (result: BroadcastResult, during?: () => void, resumeOnly = true) => settleReceipt({
    key, settings, receipt, resumeOnly, current: () => state.valid,
    broadcast: async () => { state.lookups++; during?.(); return result; },
  }, storage);
  return { current, storage, state, settle, matches };
}

for (const fault of ["other", "offline"]) {
  test(`a ${fault} provider before recovery never receives a signature`, async t => {
    const { state, matches, settle } = resources(t);
    state.fault = fault;
    await assert.rejects(settle(outcomes[0]));
    assert.equal(state.lookups, 0);
    assert.ok(matches());
  });
  for (const result of outcomes) {
    for (const resume of [false, true]) {
      test(`${resume ? "recovery" : "fresh"} ${result.state} keeps the receipt when a provider becomes ${fault}`, async t => {
        const { state, matches, settle } = resources(t);
        await assert.rejects(settle(result, () => { state.fault = fault; }, resume));
        assert.ok(matches());
        assert.equal(state.checks, resume ? 4 : 2);
        state.fault = "";
        assert.equal(await settle(result), result);
        assert.equal(matches(), false);
        assert.equal(state.lookups, 2);
      });
    }
  }
}

test("a replaced receipt with the same signature, a changed account or bad storage cannot settle", async t => {
  const { storage, current, state, settle, matches } = resources(t);
  for (const next of [{ ...receipt, index: "8" }, { ...receipt, lastValidBlockHeight: 82 }]) {
    const changed = JSON.stringify(next);
    await assert.rejects(settle(outcomes[0], () => current.setItem(key, changed)));
    assert.equal(clearReceipt(key, receipt, storage), false);
    assert.equal(current.getItem(), changed);
    current.setItem(key, JSON.stringify(receipt));
  }
  await assert.rejects(settle(outcomes[0], () => { state.valid = false; }));
  state.valid = true;
  current.removeItem = () => { throw new Error("No storage"); };
  await assert.rejects(settle(outcomes[0]), /storage/);
  assert.ok(matches());
  current.getItem = () => { throw new Error("No storage"); };
  await assert.rejects(settle(outcomes[0]), /unavailable/);
  assert.equal(state.lookups, 4);
  if (globalThis.navigator?.locks) {
    const available = await navigator.locks.request(key, { ifAvailable: true }, lock => !!lock);
    assert.ok(available, "a failed removal must release the receipt lock");
  }
});

test("ambiguous, mismatched or nonterminal results preserve the receipt", async t => {
  const { settle, matches } = resources(t);
  const refusal = { state: "notSent" as const, message: "", error: null, stats };
  await assert.rejects(settle(refusal));
  await assert.rejects(settle({ ...outcomes[0], signature: "different" }));
  await assert.rejects(settle({ ...outcomes[0], status: { ...status, signature: "different" } }));
  await assert.rejects(settle({ ...outcomes[0], status: { ...status, confirmationStatus: "processed" } }));
  await settle({ state: "undecided", message: "wait", signature, stats });
  await settle({ state: "cancelled", signature, stats });
  assert.ok(matches());
  await settle(refusal, undefined, false);
  assert.ok(!matches());
});

test("competing writers reserve one minimal public receipt", async t => {
  const { storage, current, matches } = resources(t);
  current.removeItem();
  const other = { ...receipt, index: "99" };
  const first = { ...receipt, extra: "discard this" };
  assert.deepEqual(await Promise.all([first, other].map(r => reserveReceipt(key, r, () => true, storage))), [true, false]);
  assert.ok(matches());
  assert.deepEqual(JSON.parse(current.getItem()!), receipt);
});
