import assert from "node:assert/strict";
import test from "node:test";
import { CREATOR, ENDPOINTS, fixture } from "./e2e/fixture.ts";
import { loadQuote } from "./quote.ts";
import { prepareReview } from "./proposal.ts";
import { pendingKey, settle, submit } from "./submission.ts";
import type { Device } from "./submission.ts";

function offline() {
  const left = fixture();
  const right = fixture();
  const device: Device = {
    settings: { network: "mainnet-beta", version: 1, rpcPrimary: ENDPOINTS[0]!, rpcSecondary: ENDPOINTS[1]!,
      serverUrl: "", explorer: "solscan" },
    rpc: left.rpc,
    broadcast: {
      endpoints: [left.rpc, right.rpc],
      checkBlockhashExpiry: async () => ({
        state: "expired", blockHeight: 101, heights: [101, 101], slots: [200, 200], endpoints: [ENDPOINTS[0]!, ENDPOINTS[1]!],
      }),
    },
  };
  return { ...left, device, secondary: right.state };
}

for (const outcome of ["confirmed", "failed", "expired"] as const) {
  test(`resume a ${outcome} proposal by signature without any submission`, async () => {
    const f = offline();
    let reads = 0;
    const record = { index: "1", signature: "1".repeat(64), lastValidBlockHeight: 100 };
    for (const endpoint of f.device.broadcast.endpoints) {
      endpoint.getSignatureStatuses = async signatures => {
        assert.deepEqual(signatures, [record.signature]);
        reads++;
        return [outcome === "expired" ? null : {
          signature: record.signature, err: outcome === "failed" ? "rejected" : null, slot: 99, confirmationStatus: "confirmed",
        }];
      };
    }
    const result = settle(f.device, pendingKey(f.multisig, CREATOR), record);
    if (outcome === "confirmed") assert.equal(await result, "1");
    else await assert.rejects(result, new RegExp(outcome));
    assert.ok(reads >= 2);
    assert.equal(f.state.sent + f.secondary.sent, 0);
  });
}

for (const which of ["last-read mismatch", "context changed", "wallet rejected", "wallet changed message", "expired in wallet"] as const) {
  test(`no submission on ${which}`, async t => {
    const f = offline();
    f.device.broadcast = { ...f.device.broadcast, checkBlockhashExpiry: height => f.rpc.checkBlockhashExpiry(height) };
    const old = globalThis.fetch;
    t.after(() => { globalThis.fetch = old; });
    globalThis.fetch = f.fetch;
    const q = await loadQuote(f.rpc, f.input, f.client);
    const review = await prepareReview(f.rpc, q, CREATOR);
    if (which === "last-read mismatch") f.state.changeAt = f.state.fullReads + 2;
    let prompts = 0;
    let guardCalls = 0;
    const result = submit({
      device: f.device, review, policy: null,
      current: () => ++guardCalls === 1 || which !== "context changed",
      onWallet: () => { prompts++; },
      onPending: () => assert.fail("No receipt for an invalid wallet answer"),
      sign: async tx => {
        if (which === "wallet rejected") throw new Error("Declined");
        if (which === "wallet changed message") tx.message.recentBlockhash = f.vault;
        if (which === "expired in wallet") q.started -= 31_000;
        return tx; // unsigned fixture transaction
      },
    });
    await assert.rejects(result, /changed|did not sign|expired/);
    assert.equal(prompts, which === "context changed" || which === "last-read mismatch" ? 0 : 1);
    assert.equal(f.state.sent + f.secondary.sent, 0);
  });
}
