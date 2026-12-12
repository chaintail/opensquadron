import assert from "node:assert/strict";
import { test } from "node:test";
import { projectionRequest } from "./projection.ts";

const origin = "https://app.example";
const rpc = origin + "/v1/rpc";
const header = "X-OpenSquadron-Projection";

test("projection marking stays on the exact same-origin hosted RPC endpoint", () => {
  const signal = new AbortController().signal;
  const init = { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } };
  const display = projectionRequest(rpc, init, origin, signal, origin);
  assert.equal(new Headers(display.headers).get(header), "1");
  assert.equal(new Headers(display.headers).get("content-type"), "application/json");
  assert.equal(new Headers(init.headers).has(header), false);
  for (const input of [new URL(rpc), new Request(rpc)]) {
    assert.equal(new Headers(projectionRequest(input, init, origin, signal, origin).headers).get(header), "1");
  }
  for (const [input, server] of [
    [rpc, ""], [rpc, "https://elsewhere.example"], [rpc + "?account=a", origin],
    ["https://elsewhere.example/v1/rpc", "https://elsewhere.example"],
    ["https://app.example.net/v1/rpc", origin], [origin + "/v1/send", origin],
  ] as const) {
    assert.equal(new Headers(projectionRequest(input, init, server, signal, origin).headers).has(header), false);
  }
});

test("display reads retain both provider and request cancellation", () => {
  for (const outer of [true, false]) {
    const a = new AbortController(), b = new AbortController();
    const request = projectionRequest(rpc, { signal: b.signal }, origin, a.signal, origin);
    (outer ? a : b).abort();
    assert.equal(request.signal?.aborted, true);
  }
});
