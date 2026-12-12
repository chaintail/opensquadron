import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { SwapBuildRequest, JupiterBuildQuery } from "../src/index.ts";
import {
  buildSwapPlan, buildSwapPlanFromQuote, createJupiterClient, isSwapRefusalError,
  JUPITER_BUILD_URL, minimumOutRaw, parseJupiterBuild, parseSwapGate,
  SYSTEM_PROGRAM_ID, USDC_MINT, WSOL_MINT,
} from "../src/index.ts";
import rawDirect from "./v2/direct-1dex.json" with { type: "json" };
import rawReverse from "./v2/direct-1dex-reverse.json" with { type: "json" };
import rawByreal from "./v2/direct-byreal.json" with { type: "json" };
import rawShared from "./v2/all.json" with { type: "json" };
import rawRaydium from "./v2/routed.json" with { type: "json" };
import rawRaydiumReverse from "./v2/routed-reverse.json" with { type: "json" };
import rawSplit from "./v2/reverse-all.json" with { type: "json" };

const policy = parseSwapGate(JSON.parse(readFileSync(new URL("../../../proof/gates/s1.json", import.meta.url), "utf8")));
const taker = "E7hDQc6VJAJX4fWF5o4PVHttDYZPbNU4XCqTwzMYCxuf";
const USDC = { mint: USDC_MINT, decimals: 6, symbol: "USDC" };
const SOL = { mint: "SOL", decimals: 9, symbol: "SOL" };
function request(reverse = false): SwapBuildRequest {
  return {
    env: {
      multisig: "3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi", vault: taker, vaultIndex: 0,
      transactionIndex: "15", transactionPda: "FPy8V16BuTt1AQBny54aFg1JTDZbeBs7BEnkZhxWTKwS", ephemeralSigners: [], timeLockSec: 60,
    },
    sell: reverse ? SOL : USDC, buy: reverse ? USDC : SOL, sellAmount: reverse ? "10000000" : "2000000",
    maxSlippageBps: 50,
  };
}

function query(reverse = false): JupiterBuildQuery {
  return {
    inputMint: reverse ? WSOL_MINT : USDC_MINT, outputMint: reverse ? USDC_MINT : WSOL_MINT, taker,
    wrapAndUnwrapSol: true, amount: request(reverse).sellAmount, slippageBps: 50,
  };
}

function plan(data: unknown, reverse = false) {
  const response = parseJupiterBuild(data, query(reverse));
  return buildSwapPlanFromQuote({ ...response, policy, request: request(reverse) });
}

for (const sample of [rawDirect, rawReverse, rawByreal, rawShared, rawRaydium, rawRaydiumReverse]) {
  const reverse = sample.inputMint === WSOL_MINT;
  const labels = sample.routePlan.map(r => r.swapInfo.label);
  test("unsigned V2 " + labels.join(" → ") + (reverse ? " from SOL" : " to SOL"), () => {
    const result = plan(sample, reverse);
    assert.deepEqual(result.dexLabels, labels);
    assert.equal(result.decoded.variant, sample === rawShared ? "shared_accounts_route_v2" : "route_v2");
    assert.equal(result.decoded.user, taker);
    assert.equal(result.decoded.quotedOutAmountRaw, sample.outAmount);
    assert.equal(result.frozenMinOutRaw, minimumOutRaw(sample.outAmount, 50).toString());
    assert.equal(BigInt(sample.otherAmountThreshold) - BigInt(result.frozenMinOutRaw), 1n);
    assert.deepEqual(result.plan.lookupTables, Object.keys(sample.addressesByLookupTableAddress));
    assert.equal(result.plan.instructions.length, reverse ? 6 : 3);
    assert.equal(result.quote.fetchedAt, sample.blockhashWithMetadata.fetchedAt.secs_since_epoch * 1000 +
      Math.floor(sample.blockhashWithMetadata.fetchedAt.nanos_since_epoch / 1_000_000));
    assert.equal(result.quote.contextSlot, undefined);
    assert.equal(result.quote.routePlan[0]!.swapInfo.feeAmount, undefined);
    assert.equal(result.quote.priceImpactPct, sample.priceImpactPct);
  });
}

test("the build never supplies the signing blockhash or resolved lookup keys", () => {
  const copy = structuredClone(rawDirect);
  Object.values(copy.addressesByLookupTableAddress)[0]!.fill(taker);
  copy.blockhashWithMetadata.blockhash.fill(0);
  copy.blockhashWithMetadata.lastValidBlockHeight++;
  assert.deepEqual(plan(copy), plan(rawDirect));
});

test("reject incomplete responses, noncanonical u64s, inconsistent metadata, fees and extra instructions", () => {
  const rejects: Partial<Record<keyof typeof rawDirect, unknown>> & Record<string, unknown> = {
    transactionVersion: "0", inAmount: 2000000, outAmount: "034737528", inputMint: WSOL_MINT,
    outputMint: USDC_MINT, otherAmountThreshold: "34563840", swapMode: "ExactOut", taker: USDC_MINT,
    transaction: "forged", instructionVersion: "V1", tipInstruction: rawDirect.cleanupInstruction,
    tokenLedgerInstruction: {}, platformFeeBps: 1, feeAccount: USDC_MINT, otherInstructions: [rawDirect.swapInstruction],
    platformFee: { amount: "1" }, swapInstruction: null, routePlan: [], computeBudgetInstructions: [rawDirect.swapInstruction],
    blockhashWithMetadata: {}, setupInstructions: [rawDirect.computeBudgetInstructions[0]], cleanupInstruction: null,
    addressesByLookupTableAddress: { "bad key": [] }, priceImpactPct: 1, slippageBps: 49,
  };
  for (const [key, value] of Object.entries(rejects)) {
    assert.throws(() => plan({ ...rawDirect, [key]: value }), isSwapRefusalError, key);
  }
  for (const key of ["setupInstructions", "routePlan", "blockhashWithMetadata", "otherInstructions",
      "swapInstruction", "computeBudgetInstructions", "addressesByLookupTableAddress", "transactionVersion"]) {
    assert.throws(() => plan({ ...rawDirect, [key]: undefined }), isSwapRefusalError, key);
  }
  assert.throws(() => plan({ ...rawDirect, outAmount: "18446744073709551616" }), isSwapRefusalError);
});

test("bind the direct adapter's entire account list and flags, the pool and the quote to one path", () => {
  const keys = rawDirect.swapInstruction.accounts;
  for (const i of keys.keys()) {
    for (const field of ["pubkey", "isWritable", "isSigner"] as const) {
      const data = structuredClone(rawDirect);
      const key = data.swapInstruction.accounts[i]!;
      if (field === "pubkey") key.pubkey = SYSTEM_PROGRAM_ID;
      else key[field] = !key[field];
      assert.throws(() => plan(data), isSwapRefusalError, i + " " + field);
    }
  }
  const mutations: ((data: typeof rawShared) => void)[] = [
    b => { b.routePlan[1]!.swapInfo.ammKey = USDC_MINT; },
    b => { b.routePlan[1]!.swapInfo.inputMint = USDC_MINT; },
    b => { b.routePlan[0]!.swapInfo.outAmount = "123"; },
    b => { b.routePlan.reverse(); },
    b => { b.routePlan[0]!.bps--; },
    b => { b.swapInstruction.accounts[19]!.pubkey = USDC_MINT; },
    b => { b.swapInstruction.accounts[30]!.pubkey = taker; },
    b => { b.swapInstruction.accounts[39]!.pubkey = WSOL_MINT; },
    b => { b.swapInstruction.accounts[44]!.pubkey = taker; },
    b => { b.swapInstruction.accounts.push(b.swapInstruction.accounts[2]!); },
    b => { const bytes = Buffer.from(b.swapInstruction.data, "base64"); bytes[40] = 40; b.swapInstruction.data = bytes.toString("base64"); },
    b => { const bytes = Buffer.from(b.swapInstruction.data, "base64"); bytes[27] = 1; b.swapInstruction.data = bytes.toString("base64"); },
  ];
  for (const mutate of mutations) {
    const copy = structuredClone(rawShared);
    mutate(copy);
    assert.throws(() => plan(copy), isSwapRefusalError, mutate.toString());
  }
});

test("only the exact wrap → SyncNative → swap → vault close sequence can spend SOL", () => {
  const mutations: ((data: typeof rawReverse) => void)[] = [
    b => { b.setupInstructions.splice(1, 0, b.setupInstructions[1]!); },
    b => { b.setupInstructions.splice(2, 0, b.setupInstructions[2]!); },
    b => { b.setupInstructions[1]!.data = "AgAAAIGWmAAAAAAA"; },
    b => { b.setupInstructions[0]!.accounts.push(b.setupInstructions[0]!.accounts[0]!); },
    b => { b.setupInstructions[1]!.accounts[1]!.pubkey = USDC_MINT; },
    b => { b.setupInstructions[2]!.accounts[0]!.isWritable = false; },
    b => { b.setupInstructions.reverse(); },
    b => { b.cleanupInstruction.accounts[1]!.pubkey = USDC_MINT; },
    b => { b.cleanupInstruction.accounts[2]!.isSigner = false; },
    b => { b.cleanupInstruction.accounts.push(b.cleanupInstruction.accounts[2]!); },
  ];
  for (const mutate of mutations) {
    const copy = structuredClone(rawReverse);
    mutate(copy);
    assert.throws(() => plan(copy, true), isSwapRefusalError, mutate.toString());
  }
  assert.throws(() => plan({ ...rawReverse, cleanupInstruction: null }, true), isSwapRefusalError);
});

test("a real split quote retries once with just the G-S1 direct venue, using public keyless GETs", async () => {
  const calls: [URL, RequestInit | undefined][] = [];
  let now = 1;
  const client = createJupiterClient({
    policy, sleep: async ms => { now += ms; }, now: () => now,
    fetch: async (url, init) => {
      calls.push([new URL(String(url)), init]);
      return Response.json(calls.length === 1 ? rawSplit : rawReverse);
    },
  });
  const result = await buildSwapPlan({ client, policy }, request(true));
  assert.equal(result.attempt, "direct-fallback");
  assert.equal(client.requestCount(), 2);
  assert.equal(now, 2001);
  for (const [url, init] of calls) {
    assert.equal(url.origin + url.pathname, JUPITER_BUILD_URL);
    assert.equal(url.searchParams.get("taker"), taker);
    assert.equal(url.searchParams.get("wrapAndUnwrapSol"), "true");
    assert.equal(url.searchParams.get("transactionVersion"), "0");
    assert.equal(init?.method, "GET");
    assert.equal(init?.body, undefined);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.referrerPolicy, "no-referrer");
    assert.equal(init?.cache, "no-store");
  }
  assert.equal(calls[0]![0].searchParams.get("dexes"), "1DEX,Byreal,Raydium CLMM");
  assert.equal(calls[1]![0].searchParams.get("dexes"), "1DEX");
  assert.equal(calls[1]![0].searchParams.get("onlyDirectRoutes"), "true");
});

test("tampering and oversized responses never prompt a blind fallback and aborts stop new requests", async () => {
  const abort = new AbortController();
  let calls = 0;
  const client = createJupiterClient({
    policy, signal: abort.signal, sleep: async () => {}, now: () => 0, minIntervalMs: 0,
    fetch: async () => {
      calls++;
      if (calls === 1) return Response.json({ ...rawDirect, taker: USDC_MINT });
      if (calls === 2) return new Response("x".repeat(512 * 1024 + 1));
      abort.abort();
      return Response.json(rawDirect);
    },
  });
  await assert.rejects(buildSwapPlan({ client, policy }, request()), isSwapRefusalError);
  assert.equal(calls, 1);
  await assert.rejects(client.build(query()), isSwapRefusalError);
  await assert.rejects(client.build(query()), { name: "AbortError" });
  await assert.rejects(client.build(query()), { name: "AbortError" });
  assert.equal(calls, 3);
});
