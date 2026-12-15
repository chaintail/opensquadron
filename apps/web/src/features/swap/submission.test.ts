import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { CREATOR, ENDPOINTS, fixture } from "./e2e/fixture.ts";
import { loadQuote } from "./quote.ts";
import { prepareReview } from "./proposal.ts";
import { pendingKey, settle, submit, swapReceipt } from "./submission.ts";
import type { Device } from "./submission.ts";

function browser(t: TestContext, request: typeof fetch) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const fetch = globalThis.fetch;
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { data.set(key, value); },
    removeItem(key: string) { data.delete(key); },
  } });
  globalThis.fetch = request;
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else Reflect.deleteProperty(globalThis, "localStorage");
    globalThis.fetch = fetch;
  });
  return data;
}

const saved = { index: "1", signature: "1".repeat(63) + "2", lastValidBlockHeight: 100 };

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
  test(`resume a ${outcome} proposal by signature without any submission`, async t => {
    const f = offline();
    let reads = 0;
    const record = { ...saved };
    const data = browser(t, f.fetch);
    const key = pendingKey(f.multisig, CREATOR);
    data.set(key, JSON.stringify(record));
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
    assert.equal(data.has(key), false);
    assert.equal(f.state.genesis, 4);
    assert.equal(f.state.sent + f.secondary.sent, 0);
  });
}

for (const which of ["last-read mismatch", "context changed", "wallet rejected", "wallet changed message", "expired in wallet"] as const) {
  test(`no submission on ${which}`, async t => {
    const f = offline();
    f.device.broadcast = { ...f.device.broadcast, checkBlockhashExpiry: height => f.rpc.checkBlockhashExpiry(height) };
    browser(t, f.fetch);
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

test("a provider on another network cannot see or clear the pending swap signature", async t => {
  const f = offline();
  const data = browser(t, f.fetch);
  const key = pendingKey(f.multisig, CREATOR);
  data.set(key, JSON.stringify(saved));
  f.state.wrongGenesis = true;
  let reads = 0;
  for (const endpoint of f.device.broadcast.endpoints) {
    endpoint.getSignatureStatuses = async () => { reads++; return [null]; };
  }
  await assert.rejects(settle(f.device, key, saved), /different network/);
  assert.equal(reads, 0);
  assert.equal(f.state.sent + f.secondary.sent, 0);
  assert.equal(data.get(key), JSON.stringify(saved));
});

test("a provider that switches during lookup cannot decide or erase a swap", async t => {
  const f = offline();
  const data = browser(t, f.fetch);
  const key = pendingKey(f.multisig, CREATOR);
  data.set(key, JSON.stringify(saved));
  for (const endpoint of f.device.broadcast.endpoints) {
    endpoint.getSignatureStatuses = async () => {
      f.state.wrongGenesis = true;
      return [{ signature: saved.signature, err: null, slot: 99, confirmationStatus: "confirmed" }];
    };
  }
  await assert.rejects(settle(f.device, key, saved), /different network/);
  assert.equal(data.get(key), JSON.stringify(saved));
  assert.equal(f.state.sent + f.secondary.sent, 0);
});

test("a newer tab receipt is never erased by an old check", async t => {
  const f = offline();
  const data = browser(t, f.fetch);
  const key = pendingKey(f.multisig, CREATOR);
  const newer = { ...saved, index: "2", signature: "1".repeat(63) + "3" };
  data.set(key, JSON.stringify(saved));
  for (const endpoint of f.device.broadcast.endpoints) {
    endpoint.getSignatureStatuses = async () => {
      data.set(key, JSON.stringify(newer));
      return [{ signature: saved.signature, err: null, slot: 99, confirmationStatus: "confirmed" }];
    };
  }
  await assert.rejects(settle(f.device, key, saved), /receipt changed/);
  assert.equal(data.get(key), JSON.stringify(newer));
  await assert.rejects(settle(f.device, key, saved), /receipt changed/);
  assert.equal(f.state.sent + f.secondary.sent, 0);
});

test("only Mainnet can look up a stored swap", async t => {
  const f = offline();
  const data = browser(t, f.fetch);
  const key = pendingKey(f.multisig, CREATOR);
  data.set(key, JSON.stringify(saved));
  await assert.rejects(settle({ ...f.device, settings: { ...f.device.settings, network: "devnet" } }, key, saved), /Mainnet/);
  assert.equal(data.get(key), JSON.stringify(saved));
  assert.equal(f.state.genesis + f.state.statusReads + f.secondary.statusReads, 0);
});

test("corrupt, overlong, unexpected or inaccessible receipt data is not equivalent to an empty slot", t => {
  const f = offline();
  const data = browser(t, f.fetch);
  const key = pendingKey(f.multisig, CREATOR);
  assert.deepEqual(swapReceipt(key), { kind: "empty" });
  for (const value of ["{", " ".repeat(513), "null", JSON.stringify({ ...saved, index: "0" }),
    JSON.stringify({ ...saved, signature: "1".repeat(64) }), JSON.stringify({ ...saved, signed: "extra" })]) {
    data.set(key, value);
    assert.deepEqual(swapReceipt(key), { kind: "invalid" });
    assert.equal(data.get(key), value);
  }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get: () => { throw new Error("blocked"); } });
  assert.deepEqual(swapReceipt(key), { kind: "unavailable" });
});

test("aborting settle cancels broadcast polling immediately and leaves receipt intact", async t => {
  const f = offline();
  const data = browser(t, f.fetch);
  const key = pendingKey(f.multisig, CREATOR);
  data.set(key, JSON.stringify(saved));
  const abort = new AbortController();
  for (const endpoint of f.device.broadcast.endpoints) {
    endpoint.getSignatureStatuses = async () => {
      abort.abort();
      return [{ signature: saved.signature, err: null, slot: 99, confirmationStatus: "processed" }];
    };
  }
  const result = await settle(f.device, key, saved, abort.signal);
  assert.equal(result, undefined);
  assert.equal(data.get(key), JSON.stringify(saved));
});
