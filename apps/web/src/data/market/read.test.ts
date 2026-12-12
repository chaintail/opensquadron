import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { KEYLESS_ASSETS, PYTH_RECEIVER_PROGRAM, WRAPPED_SOL_MINT } from "@opensquadron/market/keyless";
import type { AccountInfo } from "@opensquadron/contracts";
import { VERIFIED_USDC_MINT } from "../live/tokens.ts";
import { activeReads, observedPrices, readPrices, requestMints } from "./read.ts";

const now = 1_800_000_000_000;
const quote = { source: "cmc", value: "123.45", observedAt: now, stale: false };
const sample = { ...quote, readings: [quote], disagreement: { marked: false, limitBps: 100, bps: null, compared: [] } };
const server = "https://prices.invalid";
const rpcPair = ["https://a.invalid", "https://b.invalid"] as const;
const oracle = KEYLESS_ASSETS.find((a) => a.mint === WRAPPED_SOL_MINT)!;
const tick = () => new AbortController().signal;
const response = (data: unknown) => new Response(JSON.stringify(data));

function priceAccount(price = 12_345n): AccountInfo {
  const data = Buffer.alloc(134);
  data.set([0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd]);
  data[40] = 1; // Fully verified PriceUpdateV2.
  data.set(Buffer.from(oracle.pythFeedId, "hex"), 41);
  data.writeBigInt64LE(price, 73);
  data.writeInt32LE(-2, 89);
  data.writeBigInt64LE(BigInt(now / 1_000), 93);
  return { dataB64: data.toString("base64"), executable: false, address: oracle.pythAccount, slot: 9, owner: PYTH_RECEIVER_PROGRAM, lamports: "100" };
}

test("direct, invalid and unconfigured sources never contact a server", async () => {
  let sent = 0;
  for (const url of ["", "http://notlocal.invalid", "https://name@server.invalid", server + "/api", server + "?key=x"]) {
    const data = await readPrices({ server: url }, ["SOL"], tick(), async () => { sent++; throw new Error("Unexpected request"); });
    assert.equal(data.hosted.status, "off");
    assert.equal(data.oracle.status, "off");
  }
  assert.equal(sent, 0);
  assert.equal(activeReads({ server, rpcPair: [rpcPair[0], rpcPair[0]] }, ["SOL"]).oracle, false);
  assert.equal(activeReads({ server, rpcPair }, ["7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"]).oracle, false);
  assert.deepEqual(requestMints(["SOL", "SOL", "__proto__", "USDC"]), ["SOL"]);
  const many = Array.from({ length: 65 }, (_, index) => new PublicKey(new Uint8Array(32).fill(index + 1)).toBase58());
  assert.equal(requestMints(many).length, 50);
});

test("one composite batch contains only requested unique mints, with no cookies, referrer or leaked endpoint", async () => {
  const calls: string[] = [];
  const result = await readPrices({ server }, ["SOL", "SOL", WRAPPED_SOL_MINT, "USDC"], tick(), async (input, options) => {
    calls.push(String(input));
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.redirect, "error");
    assert.equal(options?.referrerPolicy, "no-referrer");
    assert.equal(options?.headers, undefined);
    assert.equal(options?.body, undefined);
    return response({ SOL: { ...sample, endpoint: "redacted" }, [VERIFIED_USDC_MINT]: sample, [WRAPPED_SOL_MINT]: { value: "bad" } });
  });
  assert.deepEqual(calls, [server + "/v1/market/composite?mints=SOL%2C" + WRAPPED_SOL_MINT]);
  assert.equal(result.hosted.status, "ok");
  assert.deepEqual(result.hosted.byMint.SOL?.reference, quote);
  assert.equal(result.hosted.byMint[VERIFIED_USDC_MINT], undefined);
  assert.equal(result.hosted.byMint[WRAPPED_SOL_MINT]?.invalid, true);
  assert.doesNotMatch(JSON.stringify(result), /redacted/);
});

test("unavailable, oversized and rate-limited requests keep their actual status without echoing body data", async () => {
  for (const make of [() => new Response("x".repeat(550_000)), () => response([]), () => new Response("sensitive", { status: 502 })]) {
    const got = await readPrices({ server }, ["SOL"], tick(), async () => make());
    assert.equal(got.hosted.status, "unavailable");
    assert.doesNotMatch(JSON.stringify(got), /sensitive/);
  }
  const start = Date.now();
  const limited = await readPrices({ server }, ["SOL"], tick(), async () => new Response("sensitive", { status: 429, headers: { "Retry-After": "5" } }));
  assert.equal(limited.hosted.status, "limited");
  assert.ok(limited.hosted.retryAt! >= start + 5000);
});

test("mount cleanup cancels before dispatch and changing the selected assets aborts in flight", async () => {
  const first = new AbortController();
  let count = 0;
  const load = readPrices({ server }, ["SOL"], first.signal, async () => { count++; return response({}); });
  first.abort();
  await assert.rejects(load, /abort/i);
  assert.equal(count, 0);
  const second = new AbortController();
  const later = readPrices({ server }, ["SOL"], second.signal, async (_, init) => {
    count++;
    second.abort();
    assert.equal(init?.signal?.aborted, true);
    return response({ SOL: sample });
  });
  await assert.rejects(later, /abort/i);
  assert.equal(count, 1);
});

test("the pinned Pyth account requires the exact owner, feed id, full verification and positive price", () => {
  const account = priceAccount();
  const result = observedPrices(["SOL", WRAPPED_SOL_MINT], [account], now);
  assert.deepEqual(result.SOL, { source: "pyth", observedAt: now, sourceAt: now, slot: 9, stale: false, value: "123.45" });
  assert.deepEqual(result.SOL, result[WRAPPED_SOL_MINT]);
  assert.deepEqual(Object.keys(observedPrices(["SOL"], [account], now)), ["SOL"]);
  const invalidData = (offset: number) => {
    const bytes = Buffer.from(account.dataB64, "base64");
    bytes[offset] = 0;
    return { ...account, dataB64: bytes.toString("base64") };
  };
  for (const bad of [{ ...account, address: WRAPPED_SOL_MINT }, { ...account, owner: VERIFIED_USDC_MINT }, { ...account, executable: true },
    priceAccount(0n), invalidData(40), invalidData(41), null]) assert.deepEqual(observedPrices(["SOL"], [bad], now), {});
});

test("a direct read requests only pinned public feeds on two endpoints, rejecting divergent replies", async () => {
  for (const disagree of [false, true]) {
    const urls = new Set<string>();
    const replies = await readPrices({ server: "", rpcPair }, ["SOL", WRAPPED_SOL_MINT], tick(), async (url, init) => {
      urls.add(String(url));
      const request = JSON.parse(String(init?.body));
      assert.equal(request.method, "getMultipleAccounts");
      assert.deepEqual(request.params[0], [oracle.pythAccount]);
      const row = priceAccount(disagree && String(url).includes("a.invalid") ? 1n : 2n);
      const account = { data: [row.dataB64, "base64"], owner: row.owner, executable: false, lamports: 100, rentEpoch: 1 };
      return response({ id: request.id, jsonrpc: "2.0", result: { context: { slot: row.slot }, value: [account] } });
    });
    assert.equal(urls.size, 2);
    assert.equal(replies.oracle.status, disagree ? "mismatch" : "ok");
    assert.equal(replies.oracle.byMint.SOL?.value, disagree ? undefined : "0.02");
    assert.equal(replies.hosted.status, "off");
  }
});
