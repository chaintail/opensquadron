import { test } from "node:test";
import assert from "node:assert/strict";
import { liveMarket } from "./market.ts";
import { LiveDataError, MarketNotConfiguredError } from "./errors.ts";
import { context, testSource, LIVE_MULTISIG } from "./testsupport/source.ts";
import { FIXTURE_USDC } from "../fixture/data.ts";

const reading = (value: string, stale = false) => ({ value, source: "coingecko", observedAt: 1796385600000, endpoint: "https://read.test/v1/market/prices", stale });

test("server price reads keep provenance and keyless prices fill missing and stale assets exactly", async () => {
  const calls: string[] = [];
  const market = liveMarket({ serverUrl: "https://read.test", fetch: async input => {
    const url = String(input); calls.push(url);
    if (url.startsWith("https://read.test/")) return Response.json({ [FIXTURE_USDC]: reading("1"), SOL: reading("100", true) });
    return new Response('{"So11111111111111111111111111111111111111112":{"usdPrice":138.1234567890123456789}}');
  } }, context().signal);
  const result = await market.prices(["SOL", FIXTURE_USDC, "SOL"]);
  assert.equal(result.SOL!.value, "138.1234567890123456789");
  assert.equal(result.SOL!.source, "jupiter"); assert.equal(result.SOL!.stale, false);
  assert.deepEqual(result[FIXTURE_USDC], reading("1"));
  assert.equal(calls.length, 2); assert.ok(calls[0]!.includes("/v1/market/prices?mints="));
});

test("a server outage preserves keyless readings; empty price requests make no call", async () => {
  let count = 0;
  const market = liveMarket({ serverUrl: "https://read.test", fetch: async input => {
    count++;
    if (String(input).startsWith("https://read.test")) return new Response("unavailable", { status: 503 });
    return new Response('{"So11111111111111111111111111111111111111112":{"usdPrice":42.000000000000000001}}');
  } }, context().signal);
  assert.deepEqual(await market.prices([]), {}); assert.equal(count, 0);
  assert.equal((await market.prices(["SOL"])).SOL!.value, "42.000000000000000001");
});

test("market server endpoints validate results and do not read squadron projections", async () => {
  const paths: string[] = [];
  const market = liveMarket({ serverUrl: "https://read.test", fetch: async input => {
    const path = new URL(String(input)).pathname; paths.push(path);
    if (path.endsWith("history")) return Response.json([{ t: 1796385600000, price: "1.0001" }]);
    if (path.endsWith("global")) return Response.json({ marketCapUsd: "1000", btcDominancePct: "50", observedAt: 1796385600000 });
    return Response.json([]);
  } }, context().signal);
  assert.equal((await market.history("SOL", "30D"))[0]!.price, "1.0001");
  assert.deepEqual(await market.pools(FIXTURE_USDC), []);
  assert.equal((await market.global()).marketCapUsd, "1000");
  assert.deepEqual(await market.calls(), []);
  assert.deepEqual(paths, ["/v1/market/history", "/v1/market/pools", "/v1/market/global", "/v1/market/calls"]);
  await assert.rejects(liveMarket({}, context().signal).history("SOL", "1D"), { code: "UNAVAILABLE" });
});

test("market outages leave exact balances visible and stop incomplete NAV", async () => {
  const { provider } = testSource({ market: { async prices() { throw new Error("Price reader unavailable"); } } });
  const balances = await provider.read("useBalances", { multisig: LIVE_MULTISIG }, context());
  assert.equal(balances[1]!.amount, "9007199254740993");
  assert.ok(balances.every(b => b.valueUsd === undefined));
  await assert.rejects(provider.read("useOverview", { multisig: LIVE_MULTISIG }, context()), { code: "UNAVAILABLE" });
});

test("liveMarket default globalThis.fetch preserves the globalThis receiver", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  function strictFetch(this: unknown): Promise<Response> {
    if (this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    calls++;
    return Promise.resolve(Response.json({ marketCapUsd: "1000", btcDominancePct: "50", observedAt: 1796385600000 }));
  }
  globalThis.fetch = strictFetch as typeof fetch;
  try {
    const market = liveMarket({ serverUrl: "https://read.test" }, context().signal);
    const globalMetrics = await market.global();
    assert.equal(globalMetrics.marketCapUsd, "1000");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a server 429 is a rate limit with the server's wait; prices still fall back to keyless", async () => {
  const market = liveMarket({ serverUrl: "https://read.test", fetch: async input => {
    if (String(input).startsWith("https://read.test")) {
      return Response.json({ error: { code: "RATE_LIMITED", message: "Too many RPC requests. Try again shortly." } }, { status: 429, headers: { "retry-after": "7" } });
    }
    return new Response('{"So11111111111111111111111111111111111111112":{"usdPrice":42}}');
  } }, context().signal);
  const before = Date.now();
  const error = await market.global().catch((e: unknown) => e) as { code?: string; retryAt?: number };
  assert.equal(error.code, "RATE_LIMITED");
  assert.ok(error.retryAt! >= before + 7_000 && error.retryAt! <= Date.now() + 7_000);
  assert.equal((await market.prices(["SOL"])).SOL!.source, "jupiter");
});

test("only an absent market endpoint or an explicit unconfigured response can skip retries", async () => {
  const unconfigured = { error: { code: "PROVIDER_NOT_CONFIGURED", message: "private provider setting" } };
  const read = (status: number, body: string) => liveMarket({
    serverUrl: "https://read.test", fetch: async () => new Response(body, { status }),
  }, context().signal).history("SOL", "1D");
  await assert.rejects(liveMarket({}, context().signal).history("SOL", "1D"), MarketNotConfiguredError);
  await assert.rejects(read(503, JSON.stringify(unconfigured)), (e: unknown) =>
    e instanceof MarketNotConfiguredError && !e.message.includes("private"));
  for (const [status, body] of [
    [503, "outage"], [503, '{"error":{"code":"UPSTREAM_UNAVAILABLE"}}'],
    [503, '{"code":"PROVIDER_NOT_CONFIGURED"}'], [500, JSON.stringify(unconfigured)],
  ] as const) {
    await assert.rejects(read(status, body), (e: unknown) =>
      e instanceof LiveDataError && e.code === "UNAVAILABLE" && !(e instanceof MarketNotConfiguredError));
  }
  await assert.rejects(read(429, JSON.stringify(unconfigured)), { code: "RATE_LIMITED" });
});
