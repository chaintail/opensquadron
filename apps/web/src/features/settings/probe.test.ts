import { test } from "node:test";
import assert from "node:assert/strict";
import { compareProbes, probeEndpoint, shortHost, slotText } from "./probe.ts";
import type { Fetch, Probe } from "./probe.ts";

const answer = (slot: number, data = "AQ=="): Fetch => async () => ({
  ok: true,
  json: async () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot }, value: [{ data: [data, "base64"], lamports: 1 }] } }),
});

test("an endpoint that answers gives its time, slot and bytes", async () => {
  let t = 0;
  const probe = await probeEndpoint("https://a.example", answer(318204551), { clock: () => (t += 42) });
  assert.deepEqual(probe, { ok: true, ms: 42, slot: 318204551, data: "AQ==" });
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

test("failures distinguish one unavailable provider from two", () => {
  const ok: Probe = { ok: true, ms: 1, slot: 1, data: "x" };
  assert.deepEqual(compareProbes(ok, { ok: false }), { kind: "down", which: 2 });
  assert.deepEqual(compareProbes({ ok: false }, ok), { kind: "down", which: 1 });
  assert.deepEqual(compareProbes({ ok: false }, { ok: false }), { kind: "down", which: "both" });
});

test("an ill-formed RPC envelope, slot or base64 payload is never accepted", async () => {
  const result = { context: { slot: 1 }, value: [{ data: ["AQ==", "base64"] }] };
  const url = "https://a.example";
  for (const response of [
    { result },
    { jsonrpc: "2.0", id: 2, result },
    { jsonrpc: "2.0", id: 1, result, error: { code: -1 } },
    { jsonrpc: "2.0", id: 1, result: { ...result, value: [{ data: ["AQ==", "base58"] }] } },
    { jsonrpc: "2.0", id: 1, result: { ...result, value: [{ data: [] }] } },
  ]) {
    const probe = await probeEndpoint(url, async () => ({ ok: true, json: async () => response }));
    assert.equal(probe.ok, false);
  }
  for (const fetcher of [answer(-1), answer(0.5), answer(100, "!!!!!"), answer(100, "")]) {
    assert.equal((await probeEndpoint(url, fetcher)).ok, false);
  }
});

test("a cancelled request cannot mark a previous endpoint as healthy", async () => {
  const controller = new AbortController();
  const probe = await probeEndpoint("https://a.example", async (url, init) => {
    controller.abort();
    return answer(10)(url, init);
  }, { signal: controller.signal });
  assert.equal(probe.ok, false);
});

test("a provider rate limit is distinct from an unavailable network", async () => {
  const probe = await probeEndpoint("https://a.example", async () => ({ ok: false, status: 429, json: async () => null }));
  assert.deepEqual(probe, { ok: false, limited: true });
});

test("long hosts are cut in the middle and short ones are kept", () => {
  assert.equal(shortHost("https://api.mainnet-beta.solana.com"), "api.mainnet-beta.solana.com");
  const cut = shortHost("https://very-long-subdomain-name.another-long-label.example.com");
  assert.equal(cut.length, 30);
  assert.match(cut, /…/);
  assert.equal(slotText(318204551), "318,204,551");
  assert.equal(slotText(12), "12");
});

test("HTTP access refused stays distinct and never displays provider details", async () => {
  for (const status of [401, 403, 408, 500]) {
    let read = false;
    const probe = await probeEndpoint("https://a.example?key=secret", async () => ({
      ok: false, status, json: async () => { read = true; return "secret"; },
    }));
    assert.deepEqual(probe, status === 401 || status === 403 ? { ok: false, denied: true } : { ok: false });
    assert.equal(read, false);
  }
});

test("a canceled test never blames the provider for a late response", async () => {
  for (const status of [401, 403, 429]) {
    const abort = new AbortController();
    const probe = await probeEndpoint("https://a.example", async () => {
      abort.abort();
      return { ok: false, status, json: async () => null };
    }, { signal: abort.signal });
    assert.deepEqual(probe, { ok: false });
  }
});
