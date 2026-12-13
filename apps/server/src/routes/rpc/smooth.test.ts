import assert from "node:assert/strict";
import { test } from "node:test";
import { AllProvidersFailed, ProvidersBusy, RpcProxy } from "./proxy.ts";
import { ReadCache } from "./shared-reads.ts";
import type { ProxyOptions } from "./proxy.ts";

const T0 = 1_000_000;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** Fake clock: `sleep` registers a timer, `run` fires timers in time order until none is left. */
function clock() {
  let time = T0;
  const timers: { at: number; wake: () => void }[] = [];
  return {
    now: () => time,
    tick: (ms: number) => { time += ms; },
    sleep: (ms: number) => new Promise<void>((wake) => { timers.push({ at: time + ms, wake }); }),
    async run() {
      for (;;) {
        await settle();
        const next = timers.sort((a, b) => a.at - b.at).shift();
        if (!next) return;
        time = Math.max(time, next.at);
        next.wake();
      }
    },
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const result = (r: any) => ({ jsonrpc: "2.0", id: r.id, result: `${r.method}:${JSON.stringify(r.params ?? null)}` });
const ok = (body: any) => json(Array.isArray(body) ? body.map(result) : result(body));
const busy = (retryAfter?: string) => new Response("{}", { status: 429, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } });
const req = (method: string, id: number | string = 1, params?: unknown[]) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

type Reply = (body: any, at: number, host: string) => Response;

function rig(reply: Reply, options: Partial<ProxyOptions> = {}) {
  const c = clock();
  const calls: { at: number; host: string; body: any }[] = [];
  const fetcher = (async (input: any, init: any) => {
    const host = new URL(String(input)).hostname, body = JSON.parse(init.body);
    calls.push({ at: c.now() - T0, host, body });
    return reply(body, c.now() - T0, host);
  }) as typeof fetch;
  const transport = new RpcProxy({
    providers: [{ name: "only", url: "https://only.test/" }], fetcher, timeoutMs: 1_000, now: c.now, sleep: c.sleep,
    cooldownMs: 30_000, queueMaxMs: 6_000, drainRps: 10, cacheMs: 2_000, ...options,
  });
  // These tests exercise the opt-in portfolio sharing policy.
  const proxy = { handle: (body: unknown) => transport.handle(body, "projection") };
  /** Sends every body at once, runs the clock to the end and returns each outcome. */
  const all = async (bodies: unknown[]) => {
    const outcomes = Promise.allSettled(bodies.map((b) => proxy.handle(b)));
    await c.run();
    return outcomes;
  };
  return { proxy, calls, clock: c, all, at: () => calls.map((x) => x.at) };
}

const value = (o: PromiseSettledResult<unknown>) => (o as PromiseFulfilledResult<any>).value;

test("SMOOTH: a 429 pauses the provider for Retry-After (default 1 s, capped at 5 s) and the request then succeeds", async () => {
  for (const [header, wait] of [["2", 2_000], [undefined, 1_000], ["soon", 1_000], ["30", 5_000]] as const) {
    let first = true;
    const r = rig((b) => (first ? ((first = false), busy(header)) : ok(b)));
    const [o] = await r.all([req("getSlot", "a")]);
    assert.deepEqual(value(o!), { jsonrpc: "2.0", id: "a", result: "getSlot:null" }, String(header));
    assert.deepEqual(r.at(), [0, wait], String(header));
  }
});

test("SMOOTH: after a pause waiting requests are released at RPC_PROXY_DRAIN_RPS, and a request arriving meanwhile queues", async () => {
  const r = rig((b, at) => (at < 1_000 ? busy("1") : ok(b)));
  const outcomes = Promise.allSettled([1, 2, 3, 4, 5].map((id) => r.proxy.handle(req("getSlot", id))));
  await settle();
  const late = r.proxy.handle(req("getSlot", 6)); // arrives while the provider is paused: no upstream call now
  await r.clock.run();
  assert.deepEqual((await outcomes).map((o) => value(o).id), [1, 2, 3, 4, 5]);
  assert.equal((await late as any).id, 6);
  assert.deepEqual(r.at(), [0, 0, 0, 0, 0, 1_000, 1_100, 1_200, 1_300, 1_400, 1_500]);
});

test("SMOOTH: when the queue deadline passes under 429s the request fails as busy with a Retry-After", async () => {
  const r = rig(() => busy("5"));
  const [o] = await r.all([req("getSlot")]);
  assert.equal(o!.status, "rejected");
  const error = (o as PromiseRejectedResult).reason;
  assert.ok(error instanceof ProvidersBusy);
  assert.equal(error.retryAfterSeconds, 5);
  assert.deepEqual(r.at(), [0, 5_000]); // the next turn (10 s) is past the 6 s deadline counted from the start
});

test("SMOOTH: a failure that is not a 429 still fails at once, and with one 429 provider and one broken one the answer is unavailable", async () => {
  const down = rig(() => json({}, 503));
  const [o] = await down.all([req("getSlot")]);
  assert.ok((o as PromiseRejectedResult).reason instanceof AllProvidersFailed);
  assert.deepEqual(down.at(), [0]);

  const mixed = rig((_b, _at, host) => (host === "a.test" ? json({}, 503) : busy("4")), {
    providers: [{ name: "a", url: "https://a.test/" }, { name: "b", url: "https://b.test/" }],
  });
  const [m] = await mixed.all([req("getSlot")]);
  assert.ok((m as PromiseRejectedResult).reason instanceof AllProvidersFailed);
  assert.deepEqual(mixed.calls.map((c) => `${c.host}@${c.at}`), ["a.test@0", "b.test@0", "b.test@4000"]);
});

test("SMOOTH: identical concurrent shared reads make one upstream call; key order in params does not matter", async () => {
  const r = rig(ok);
  const bodies = Array.from({ length: 10 }, (_, i) =>
    req("getAccountInfo", `id${i}`, ["Acct", i % 2 ? { encoding: "base64", commitment: "confirmed" } : { commitment: "confirmed", encoding: "base64" }]));
  const outcomes = await r.all(bodies);
  assert.equal(r.calls.length, 1);
  outcomes.forEach((o, i) => assert.equal(value(o).id, `id${i}`));
  assert.ok(outcomes.every((o) => value(o).result === value(outcomes[0]!).result));

  // Joiners of a failed call ask again once on their own (sharing that retry), then give up.
  const failing = rig(() => json({}, 503));
  const failed = await failing.all([req("getBalance", 1, ["A"]), req("getBalance", 2, ["A"]), req("getBalance", 3, ["A"])]);
  assert.equal(failing.calls.length, 2);
  assert.ok(failed.every((o) => (o as PromiseRejectedResult).reason instanceof AllProvidersFailed));
});

test("SMOOTH: a shared read is reused inside RPC_PROXY_CACHE_MS and fetched again after it; 0 keeps only in-flight sharing", async () => {
  const r = rig(ok);
  await r.proxy.handle(req("getBalance", 1, ["A"]));
  r.clock.tick(1_999);
  assert.equal((await r.proxy.handle(req("getBalance", 2, ["A"])) as any).id, 2);
  assert.equal(r.calls.length, 1);
  r.clock.tick(1);
  await r.proxy.handle(req("getBalance", 3, ["A"]));
  assert.equal(r.calls.length, 2);

  const off = rig(ok, { cacheMs: 0 });
  await off.all([req("getBalance", 1, ["A"]), req("getBalance", 2, ["A"])]);
  await off.proxy.handle(req("getBalance", 3, ["A"]));
  assert.equal(off.calls.length, 2);
});

test("SMOOTH: methods a signing flow needs fresh are never shared or cached", async () => {
  const r = rig(ok);
  const methods = ["getLatestBlockhash", "getSlot", "getSignatureStatuses", "isBlockhashValid", "sendTransaction", "simulateTransaction"];
  await r.all(methods.flatMap((m) => [req(m, 1, ["x"]), req(m, 2, ["x"])]));
  await r.all(methods.map((m) => req(m, 3, ["x"])));
  assert.equal(r.calls.length, methods.length * 3);
});

test("SMOOTH: a batch sends only items not cached or in flight and returns every caller id in place", async () => {
  const r = rig(ok);
  await r.proxy.handle(req("getBalance", 0, ["A"]));
  const out = await r.proxy.handle([
    req("getBalance", "x", ["A"]), req("getSlot", "y"), req("getBalance", "x", ["B"]), req("getBalance", 7, ["A"]),
    req("getBalance", "z", ["B"]), req("requestAirdrop", "w"),
  ]) as any[];
  assert.deepEqual(out.map((a) => [a.id, a.result ?? a.error.code]), [
    ["x", 'getBalance:["A"]'], ["y", "getSlot:null"], ["x", 'getBalance:["B"]'], [7, 'getBalance:["A"]'],
    ["z", 'getBalance:["B"]'], ["w", -32601],
  ]);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.calls[1]!.body.map((b: any) => b.method), ["getSlot", "getBalance"]);
});

test("SMOOTH: an error answer is passed on but never cached", async () => {
  const r = rig((b) => json({ jsonrpc: "2.0", id: b.id, error: { code: -32602, message: "Invalid params" } }));
  for (const id of [1, 2]) assert.equal((await r.proxy.handle(req("getBalance", id, ["bad"])) as any).error.code, -32602);
  assert.equal(r.calls.length, 2);
});

test("SMOOTH: a 429 during the release keeps every waiting request's place; a burst past a 3 s window is fully served", async () => {
  // Provider allows 45 calls per sliding 3 s and says Retry-After: 1, shorter than its window.
  const window: number[] = [];
  const limited: Reply = (b, at) => {
    while (window.length && window[0]! <= at - 3_000) window.shift();
    if (window.length >= 45) return busy("1");
    window.push(at);
    return ok(b);
  };
  const r = rig(limited, { drainRps: 20 });
  const outcomes = await r.all(Array.from({ length: 80 }, (_, i) => req("getBalance", i, [`A${i}`])));
  assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 80);
  // After the burst, upstream answers go out oldest first: the 35 refused at t=0 in arrival order.
  const served = r.calls.filter((c) => c.at >= 3_000).map((c) => c.body.params[0]);
  assert.deepEqual(served.filter((a, n) => served.indexOf(a) === n), Array.from({ length: 35 }, (_, i) => `A${45 + i}`));
});

test("SMOOTH: a request that joined a shared read which ran out of time waits out its own deadline", async () => {
  const r = rig((b, at) => (at < 6_500 ? busy("1") : ok(b)));
  const first = r.proxy.handle(req("getAccountInfo", "early", ["Sq"]));
  first.catch(() => {});
  let late: Promise<unknown> | undefined;
  void r.clock.sleep(5_500).then(() => { late = r.proxy.handle(req("getAccountInfo", "late", ["Sq"])); });
  await r.clock.run();
  await assert.rejects(first, ProvidersBusy);
  assert.equal(((await late) as any).id, "late");
  assert.equal(r.calls.at(-1)!.at, 7_000);
});

test("SMOOTH: storing an answer drops the expired ones", () => {
  const cache = new ReadCache(2_000);
  const answer = { jsonrpc: "2.0" as const, id: 1, result: 1 };
  for (let i = 0; i < 50; i++) cache.set(`k${i}`, answer, 0);
  cache.set("new", answer, 2_000);
  assert.equal((cache as any).entries.size, 1);
});
