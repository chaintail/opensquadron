import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Adapter } from "@solana/wallet-adapter-base";
import type { SigningInput } from "./signingAccess.ts";
import { watchSigningAccess } from "./signingAccess.ts";

const key = "11111111111111111111111111111111";
const legacy = {} as SigningInput;
const v0 = { version: 0 } as SigningInput;

function fixture(versions: Set<number | string> | null = null) {
  const adapter = Object.assign(new EventEmitter(), {
    publicKey: { toBase58: () => key }, connected: true,
    supportedTransactionVersions: versions,
    signTransaction() {}, sendTransaction() {},
  });
  let retired = 0;
  const watch = () => watchSigningAccess(adapter as unknown as Adapter, key, "mainnet-beta", "sign", () => { retired++; });
  return { adapter, watch, count: () => retired };
}

test("ordinary adapters without version declarations retain legacy support and reject v0", () => {
  const f = fixture(), review = f.watch();
  assert.equal(review.refusal([legacy]), null);
  assert.equal(review.refusal([v0]), "unsupported");
  assert.equal(review.refusal([legacy, v0]), "unsupported");
  assert.equal(review.refusal([]), "unsupported");
  f.adapter.emit("connect", f.adapter.publicKey);
  assert.equal(review.refusal([legacy]), null);
  assert.equal(f.count(), 0);
  review.stop();
  assert.equal(f.adapter.listenerCount("connect") + f.adapter.listenerCount("disconnect"), 0);
  assert.equal(review.refusal([legacy]), "session");
});

test("ordinary adapter interrupts permanently retire this review, a new one remains available", () => {
  const f = fixture(new Set([0, "legacy"])), review = f.watch();
  assert.equal(review.refusal([v0, legacy]), null);
  f.adapter.emit("disconnect");
  f.adapter.emit("connect", f.adapter.publicKey);
  assert.equal(review.refusal([v0, legacy]), "session");
  const again = f.watch();
  assert.equal(again.refusal([v0]), null);
  f.adapter.emit("connect", { toBase58: () => "other" });
  f.adapter.emit("connect", f.adapter.publicKey);
  assert.equal(again.refusal([v0]), "session");
  assert.equal(f.count(), 2);
  review.stop();
  again.stop();
});

test("silent method or version changes reject immediately, rendering schedules only one refresh", async () => {
  for (const change of ["method", "versions", "connected"]) {
    const f = fixture(new Set([0, "legacy"])), review = f.watch();
    if (change === "method") f.adapter.signTransaction = () => {};
    if (change === "versions") f.adapter.supportedTransactionVersions!.delete(0);
    if (change === "connected") f.adapter.connected = false;
    assert.equal(review.refusal(), "session");
    assert.equal(review.refusal([v0]), "session");
    assert.equal(f.count(), 0);
    await Promise.resolve();
    assert.equal(f.count(), 1);
    review.stop();
  }
});
