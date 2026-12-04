import { test } from "node:test";
import assert from "node:assert/strict";
import { decimalFromScaled, decimalFromToken } from "./decimal.ts";
import { KEYLESS_ASSETS } from "./assets.ts";
import { decodePriceUpdateV2, readPythPrices, type AccountReader } from "./pyth.ts";
import { fetchJupiterPrices, type FetchLike } from "./jupiter.ts";
import { createKeylessMarket, keylessPrices } from "./prices.ts";

const NOW = 1_796_392_900_000;

function priceAccount(feedHex: string, price: bigint, expo: number, publishSec: number, full = true): Uint8Array {
  const head = new Uint8Array([0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd]);
  const bytes: number[] = [...head, ...new Array(32).fill(7), full ? 1 : 0];
  if (!full) bytes.push(13);
  const feed = Buffer.from(feedHex, "hex");
  const body = Buffer.alloc(32 + 8 + 8 + 4 + 8 + 8 + 8 + 8 + 8);
  feed.copy(body, 0);
  body.writeBigInt64LE(price, 32);
  body.writeBigUInt64LE(5000n, 40);
  body.writeInt32LE(expo, 48);
  body.writeBigInt64LE(BigInt(publishSec), 52);
  return new Uint8Array([...bytes, ...body]);
}

const bySymbol = (s: string) => {
  const a = KEYLESS_ASSETS.find((x) => x.symbol === s);
  if (!a) throw new Error(s);
  return a;
};

test("decimals are exact", () => {
  assert.equal(decimalFromToken("65.76448455310097"), "65.76448455310097");
  assert.equal(decimalFromToken("1.5e-7"), "0.00000015");
  assert.equal(decimalFromToken("5.2e4"), "52000");
  assert.equal(decimalFromToken("0.9990966872940577"), "0.9990966872940577");
  assert.equal(decimalFromToken("abc"), null);
  assert.equal(decimalFromScaled(6582748868n, -8), "65.82748868");
  assert.equal(decimalFromScaled(99971689n, -8), "0.99971689");
  assert.equal(decimalFromScaled(5n, -10), "0.0000000005");
  assert.equal(decimalFromScaled(7n, 2), "700");
});

test("decodes a Pyth price account, full and partial verification", () => {
  const sol = bySymbol("SOL");
  const full = decodePriceUpdateV2(priceAccount(sol.pythFeedId, 6582748868n, -8, 1796392836));
  assert.deepEqual(full, { feedId: sol.pythFeedId, value: "65.82748868", publishedAt: 1796392836000 });
  const partial = decodePriceUpdateV2(priceAccount(sol.pythFeedId, 6582748868n, -8, 1796392836, false));
  assert.equal(partial?.value, "65.82748868");
  assert.equal(decodePriceUpdateV2(new Uint8Array(10)), null);
  assert.equal(decodePriceUpdateV2(priceAccount(sol.pythFeedId, -5n, -8, 1)), null);
});

function reader(accounts: Record<string, Uint8Array | null>, calls: string[][] = []): AccountReader {
  return {
    async read(addresses) {
      calls.push([...addresses]);
      return { slot: 477399920, accounts: addresses.map((a) => accounts[a] ?? null), endpoint: "https://rpc.test" };
    },
  };
}

const oracleAccounts = (ageSec: Record<string, number>) => {
  const out: Record<string, Uint8Array> = {};
  const prices: Record<string, [bigint, number]> = {
    SOL: [6582748868n, -8],
    USDC: [99971689n, -8],
    BTC: [5011607500000n, -8],
    ETH: [153650025861n, -8],
  };
  for (const a of KEYLESS_ASSETS) {
    const [p, e] = prices[a.symbol] ?? [1n, 0];
    out[a.pythAccount] = priceAccount(a.pythFeedId, p, e, NOW / 1000 - (ageSec[a.symbol] ?? 5));
  }
  return out;
};

test("reads SOL, USDC, BTC and ETH from the oracle as Readings, flagging old ones", async () => {
  const got = await readPythPrices(KEYLESS_ASSETS, reader(oracleAccounts({ BTC: 20000 })), { now: () => NOW });
  assert.deepEqual(Object.keys(got).sort(), ["BTC", "ETH", "SOL", "USDC"]);
  assert.equal(got["SOL"]?.value, "65.82748868");
  assert.equal(got["SOL"]?.source, "pyth");
  assert.equal(got["SOL"]?.stale, false);
  assert.equal(got["BTC"]?.stale, true);
  assert.equal(got["ETH"]?.value, "1536.50025861");
  assert.equal(got["SOL"]?.slot, 477399920);
  assert.match(got["SOL"]?.endpoint ?? "", /^https:\/\/rpc\.test#/);
});

test("an account holding a different feed is refused", async () => {
  const sol = bySymbol("SOL");
  const eth = bySymbol("ETH");
  const got = await readPythPrices([sol], reader({ [sol.pythAccount]: priceAccount(eth.pythFeedId, 1n, 0, 1) }), { now: () => NOW });
  assert.deepEqual(got, {});
});

const jupiterBody =
  '{"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v":{"createdAt":"2024-06-05T08:55:25.527Z","liquidity":338516623.6216915,"usdPrice":0.9990966872940577,"blockId":477399737,"decimals":6,"priceChange24h":-0.0189},' +
  '"So11111111111111111111111111111111111111112":{"createdAt":"2024-06-05T08:55:25.527Z","liquidity":739109221.7,"usdPrice":65.76448455310097,"blockId":477399864,"decimals":9,"priceChange24h":0.13},' +
  '"3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh":{"liquidity":25015310.5,"usdPrice":52137.889766015775,"blockId":477399813,"decimals":8},' +
  '"7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs":{"liquidity":14586648.5,"usdPrice":1.5841440359644496e3,"blockId":477399858,"decimals":8}}';

function fakeFetch(body: string, status = 200, urls: string[] = []): FetchLike {
  return async (url) => {
    urls.push(url);
    return { ok: status === 200, status, text: async () => body };
  };
}

test("Jupiter prices keep every digit and carry slot and endpoint", async () => {
  const urls: string[] = [];
  const mints = KEYLESS_ASSETS.map((a) => a.mint);
  const got = await fetchJupiterPrices(mints, { fetch: fakeFetch(jupiterBody, 200, urls), now: () => NOW });
  assert.equal(urls.length, 1);
  assert.match(urls[0] ?? "", /^https:\/\/lite-api\.jup\.ag\/price\/v3\?ids=So1111/);
  assert.equal(got[bySymbol("SOL").mint]?.value, "65.76448455310097");
  assert.equal(got[bySymbol("BTC").mint]?.value, "52137.889766015775");
  assert.equal(got[bySymbol("ETH").mint]?.value, "1584.1440359644496");
  assert.equal(got[bySymbol("USDC").mint]?.slot, 477399737);
  assert.deepEqual(got[bySymbol("SOL").mint], {
    value: "65.76448455310097",
    source: "jupiter",
    observedAt: NOW,
    slot: 477399864,
    stale: false,
    endpoint: "https://lite-api.jup.ag/price/v3",
  });
});

test("keylessPrices returns SOL, USDC, BTC and ETH as Readings with no key", async () => {
  const market = createKeylessMarket({ jupiter: { fetch: fakeFetch(jupiterBody), now: () => NOW } });
  const got = await market.prices(["SOL", "USDC", "BTC", "ETH"]);
  assert.equal(market.id, "keyless");
  assert.deepEqual(Object.keys(got).sort(), ["BTC", "ETH", "SOL", "USDC"]);
  for (const r of Object.values(got)) {
    assert.equal(r.source, "jupiter");
    assert.equal(r.stale, false);
    assert.match(r.value, /^\d+(\.\d+)?$/);
    assert.ok(r.endpoint);
  }
});

test("falls back to the oracle when Jupiter is down, and for mints Jupiter omits", async () => {
  const down = await keylessPrices(["SOL", "ETH"], {
    jupiter: { fetch: fakeFetch("", 503), now: () => NOW },
    accounts: reader(oracleAccounts({})),
    pyth: { now: () => NOW },
  });
  assert.equal(down["SOL"]?.source, "pyth");
  assert.equal(down["ETH"]?.value, "1536.50025861");

  const partial = await keylessPrices(["SOL", "BTC"], {
    jupiter: { fetch: fakeFetch('{"So11111111111111111111111111111111111111112":{"usdPrice":66.1,"blockId":9}}'), now: () => NOW },
    accounts: reader(oracleAccounts({})),
    pyth: { now: () => NOW },
  });
  assert.equal(partial["SOL"]?.source, "jupiter");
  assert.equal(partial["BTC"]?.source, "pyth");
});

test("throws when no source answers", async () => {
  await assert.rejects(keylessPrices(["SOL"], { jupiter: { fetch: fakeFetch("", 503) } }), /503/);
  await assert.rejects(
    keylessPrices(["SOL"], {
      jupiter: { fetch: fakeFetch("", 503) },
      accounts: { read: async () => { throw new Error("rpc down"); } },
    }),
    /No keyless price source answered/,
  );
});

test("an unknown mint is simply absent", async () => {
  const got = await keylessPrices(["SOL"], { jupiter: { fetch: fakeFetch("{}"), now: () => NOW } });
  assert.deepEqual(got, {});
});
