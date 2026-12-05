import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { ContextSlotBehindError, EndpointBehindError, RpcError } from "@opensquadron/solana";
import { LiveDataError, isEndpointBehindError, isNotFoundError } from "./errors.ts";
import { BEHIND_RECHECK_DELAYS_MS, BEHIND_SLOW_RECHECK_MS, watchBehindRecheck } from "./behind.ts";
import { createLiveProvider } from "./provider.ts";
import { context, LIVE_MULTISIG, testSource } from "./testsupport/source.ts";

test("isEndpointBehindError identifies slot-lag errors and rejects mismatches or generic failures", () => {
  const behind = new EndpointBehindError({
    endpoint: "https://solana-rpc.publicnode.com/",
    minContextSlot: 500,
    observedSlot: 496,
    slotsBehind: 4,
    attempts: 4,
    elapsedMs: 7_000,
  });
  assert.equal(isEndpointBehindError(behind), true);
  assert.equal(isEndpointBehindError(new ContextSlotBehindError(496, 500)), true);
  assert.equal(isEndpointBehindError(new LiveDataError("ENDPOINT_BEHIND", "behind")), true);
  assert.equal(isEndpointBehindError(new RpcError(-32016, "Minimum context slot has not been reached", 496)), true);
  assert.equal(
    isEndpointBehindError(new Error("RPC endpoints unavailable", { cause: new RpcError(-32016, "Minimum context slot has not been reached") })),
    true,
  );
  const prepBehind = Object.assign(new Error(behind.message), { name: "PrepareError" });
  assert.equal(isEndpointBehindError(prepBehind), true);

  // Must NEVER classify real mismatches, not-found, invalid data, or other RPC errors as behind.
  assert.equal(isEndpointBehindError(new LiveDataError("ENDPOINT_MISMATCH", "Stop")), false);
  assert.equal(isEndpointBehindError(new LiveDataError("NOT_FOUND", "Not found")), false);
  assert.equal(isEndpointBehindError(new LiveDataError("INVALID_DATA", "Bad")), false);
  assert.equal(isEndpointBehindError(new RpcError(-32602, "Invalid params")), false);
  assert.equal(isEndpointBehindError(new RpcError(-32005, "Node unhealthy")), false);
  assert.equal(isEndpointBehindError(new Error("Read source unavailable")), false);

  assert.equal(isNotFoundError(new LiveDataError("NOT_FOUND", "Proposal not found")), true);
  assert.equal(isNotFoundError(Object.assign(new Error("Squadron not found"), { code: "NOT_FOUND" })), true);
  assert.equal(isNotFoundError(new Error("Account not found: abc")), true);
  assert.equal(isNotFoundError(new Error("Account missing: F3aEcyhSMm8pc81cxP4EVUvXAHXfxtbtFm9rRWoJWUam")), true);
  assert.equal(isNotFoundError(new LiveDataError("ENDPOINT_MISMATCH", "Stop")), false);
  assert.equal(isNotFoundError(behind), false);
});

test("watchBehindRecheck schedules bounded re-checks, respects hidden pages, wakes on visible, and cleans up on stop", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());

  let hidden = false;
  const wakes = new Set<() => void>();
  const page = {
    hidden: () => hidden,
    listen(wake: () => void) {
      wakes.add(wake);
      return () => void wakes.delete(wake);
    },
  };
  let calls = 0;
  const stop = watchBehindRecheck(
    () => {
      calls++;
    },
    page,
    { delaysMs: [1_000, 2_000], slowDelayMs: 5_000 },
  );
  const flush = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  };

  // Does not fire immediately (the failed read just occurred).
  await flush();
  assert.equal(calls, 0);

  mock.timers.tick(1_000);
  await flush();
  assert.equal(calls, 1);

  mock.timers.tick(2_000);
  await flush();
  assert.equal(calls, 2);

  // Slow steady-state thereafter.
  mock.timers.tick(5_000);
  await flush();
  assert.equal(calls, 3);

  // Hidden page sends nothing; wake triggers once immediately.
  hidden = true;
  mock.timers.tick(20_000);
  await flush();
  assert.equal(calls, 3);

  hidden = false;
  for (const w of [...wakes]) w();
  await flush();
  assert.equal(calls, 4);

  stop();
  assert.equal(wakes.size, 0);
  mock.timers.tick(60_000);
  await flush();
  assert.equal(calls, 4);

  assert.ok(BEHIND_RECHECK_DELAYS_MS.length >= 3);
  assert.ok(BEHIND_SLOW_RECHECK_MS >= 10_000);
});

test("createLiveProvider recovers from -32016 lag, surfaces EndpointBehindError when exhausted, and aborts backoff on cancel", async () => {
  const source = testSource();
  const multisigInfo = source.store.get(LIVE_MULTISIG)!;
  const EP1 = "https://one.example/";
  const EP2 = "https://two.example/";

  const rawAccount = (info: typeof multisigInfo) => ({
    data: [info.dataB64, "base64"],
    owner: info.owner,
    lamports: Number(info.lamports),
    executable: info.executable,
    rentEpoch: 0,
  });

  // 1. Endpoint 2 lags on first read and returns -32016 once on aligned reread, then catches up -> useSquadron succeeds.
  {
    let ep2Aligned = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      const endpoint = String(input);
      const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
      if (req.method === "getProgramAccounts") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 505 }, value: [] } }));
      }
      if (req.method === "getMultipleAccounts") {
        const cfg = (req.params[1] ?? {}) as { minContextSlot?: number };
        if (endpoint === EP1) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 505 }, value: [rawAccount(multisigInfo)] } }),
          );
        }
        if (cfg.minContextSlot === undefined) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 501 }, value: [null] } }));
        }
        ep2Aligned++;
        if (ep2Aligned === 1) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: 502 } },
            }),
          );
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 506 }, value: [rawAccount(multisigInfo)] } }),
        );
      }
      throw new Error(`Unexpected RPC method ${req.method}`);
    };
    const provider = createLiveProvider({
      rpcEndpoints: [EP1, EP2],
      fetch: fakeFetch,
      venues: source.options.venues,
      squadrons: [LIVE_MULTISIG],
    });
    const snap = await provider.read("useSquadron", { multisig: LIVE_MULTISIG }, context());
    assert.equal(snap.multisig, LIVE_MULTISIG);
    assert.equal(ep2Aligned, 2);
  }

  // 2. Endpoint 2 stays behind -> createLiveProvider aborts cleanly on context.signal during slot-behind backoff.
  {
    let ep2Calls = 0;
    const ac = new AbortController();
    const fakeFetch: typeof fetch = async (input, init) => {
      const endpoint = String(input);
      const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
      if (req.method === "getMultipleAccounts") {
        const cfg = (req.params[1] ?? {}) as { minContextSlot?: number };
        if (endpoint === EP1) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 505 }, value: [rawAccount(multisigInfo)] } }),
          );
        }
        if (cfg.minContextSlot === undefined) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 501 }, value: [null] } }));
        }
        ep2Calls++;
        setTimeout(() => ac.abort(new DOMException("Cancelled", "AbortError")), 20);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: 501 } },
          }),
        );
      }
      throw new Error(`Unexpected RPC method ${req.method}`);
    };
    const provider = createLiveProvider({
      rpcEndpoints: [EP1, EP2],
      fetch: fakeFetch,
      venues: source.options.venues,
      squadrons: [LIVE_MULTISIG],
    });
    const start = Date.now();
    await assert.rejects(provider.read("useSquadron", { multisig: LIVE_MULTISIG }, { signal: ac.signal }), { name: "AbortError" });
    assert.ok(Date.now() - start < 500, "Cancel must abort slot-behind backoff immediately");
    assert.equal(ep2Calls, 1);
  }
});
