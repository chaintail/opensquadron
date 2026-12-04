import { test } from "node:test";
import assert from "node:assert/strict";
import { compareProbes, probeEndpoint, providerOf, sameProvider, shortHost, slotText } from "./probe.ts";
import type { Fetch, Probe } from "./probe.ts";

const answer = (slot: number, data = "AQ=="): Fetch => async () => ({
  ok: true,
  json: async () => ({ result: { context: { slot }, value: [{ data: [data, "base64"], lamports: 1 }] } }),
});

test("an endpoint that answers gives its time, slot and bytes", async () => {
  let t = 0;
  const probe = await probeEndpoint("https://a.example", answer(318204551), () => (t += 42));
  assert.deepEqual(probe, { ok: true, ms: 42, slot: 318204551, data: JSON.stringify([["AQ==", "base64"], 1]) });
});

test("a refusal, a network error and a malformed answer all count as not answering", async () => {
  assert.deepEqual(await probeEndpoint("https://a.example", async () => ({ ok: false, json: async () => ({}) })), { ok: false });
  assert.deepEqual(await probeEndpoint("https://a.example", async () => { throw new Error("offline"); }), { ok: false });
  assert.deepEqual(await probeEndpoint("https://a.example", async () => ({ ok: true, json: async () => ({ result: { value: [null] } }) })), { ok: false });
});

test("two endpoints agree when bytes match and slots are close", () => {
  const a: Probe = { ok: true, ms: 80, slot: 100, data: "x" };
  assert.deepEqual(compareProbes(a, { ...a, slot: 140 }), { kind: "agree", slot: 140 });
  assert.deepEqual(compareProbes(a, { ...a, slot: 400 }), { kind: "disagree" });
  assert.deepEqual(compareProbes(a, { ...a, data: "y" }), { kind: "disagree" });
});

test("the first endpoint that fails is named", () => {
  const ok: Probe = { ok: true, ms: 1, slot: 1, data: "x" };
  assert.deepEqual(compareProbes(ok, { ok: false }), { kind: "down", which: 2 });
  assert.deepEqual(compareProbes({ ok: false }, ok), { kind: "down", which: 1 });
  assert.deepEqual(compareProbes({ ok: false }, { ok: false }), { kind: "down", which: 1 });
});

test("provider is the registrable name", () => {
  assert.equal(providerOf("https://mainnet.helius-rpc.com/?k=1"), "helius-rpc.com");
  assert.equal(providerOf("https://rpc.example.co.uk"), "example.co.uk");
  assert.equal(providerOf("https://api.mainnet-beta.solana.com"), "solana.com");
  assert.equal(sameProvider("https://a.rpcpool.com", "https://b.rpcpool.com"), true);
  assert.equal(sameProvider("https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"), false);
});

test("long hosts are cut in the middle and short ones are kept", () => {
  assert.equal(shortHost("https://api.mainnet-beta.solana.com"), "api.mainnet-beta.solana.com");
  const cut = shortHost("https://very-long-subdomain-name.another-long-label.example.com");
  assert.equal(cut.length, 30);
  assert.match(cut, /…/);
  assert.equal(slotText(318204551), "318,204,551");
  assert.equal(slotText(12), "12");
});
