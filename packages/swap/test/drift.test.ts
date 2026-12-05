import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertQuoteDrift,
  assertSimulatedOutput,
  checkQuoteDrift,
  checkSimulatedOutput,
  createJupiterClient,
  isSwapRefusalError,
  parseSwapGate,
  recheckProposalQuoteDrift,
  USDC_MINT,
} from "../src/index.ts";
import type { JupiterQuoteResponse } from "../src/index.ts";

function readRepoJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8")) as T;
}

const s1Gate = readRepoJson<Record<string, unknown>>("proof/gates/s1.json");
const directQuote = readRepoJson<JupiterQuoteResponse>("tools/gates/s1/receipts/quote-direct.json");

test("checkQuoteDrift accepts fresh quotes at or above frozen minimum and computes exact headroom", () => {
  const pass = checkQuoteDrift({
    frozenMinOutRaw: "15920000",
    freshOutRaw: "16080000",
    originalQuotedOutRaw: "16000000",
    buyDecimals: 9,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.status, "within_minimum");
  assert.equal(pass.willLikelyFailOnChain, false);
  assert.equal(pass.headroomAboveFrozenMinRaw, "160000");
  assert.equal(pass.headroomBps, 100); // floor(160000 * 10000 / 15920000) = 100
  assert.equal(pass.adverseDriftBps, 0);
  assert.equal(pass.favorableDriftBps, 50);
  assert.equal(pass.frozenMinExact, "0.01592");
  assert.equal(pass.freshOutExact, "0.01608");

  // Exact boundary at frozen minimum passes.
  const exact = assertQuoteDrift({
    frozenMinOutRaw: "15920000",
    freshOutRaw: "15920000",
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.headroomBps, 0);
});

test("checkQuoteDrift refuses when fresh quote drops below frozen minimum by even 1 raw unit", () => {
  const fail = checkQuoteDrift({
    frozenMinOutRaw: "15920000",
    freshOutRaw: "15919999",
    originalQuotedOutRaw: "16000000",
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.status, "below_frozen_minimum");
  assert.equal(fail.willLikelyFailOnChain, true);
  assert.equal(fail.shortfallBelowFrozenMinRaw, "1");
  assert.equal(fail.adverseDriftBps, 51); // ceil((80001 * 10000) / 16000000) = 51 bps (roundUp!)
  assert.equal(fail.refusal?.code, "QUOTE_DRIFT_BELOW_MINIMUM");

  assert.throws(
    () =>
      assertQuoteDrift({
        frozenMinOutRaw: "15920000",
        freshOutRaw: "15919999",
        originalQuotedOutRaw: "16000000",
      }),
    (err: unknown) =>
      isSwapRefusalError(err) &&
      err.code === "QUOTE_DRIFT_BELOW_MINIMUM" &&
      err.refusal.code === "QUOTE_DRIFT_BELOW_MINIMUM" &&
      err.refusal.shortfallRaw === "1",
  );
});

test("checkQuoteDrift enforces maxAdverseDriftBps with explicit roundUp", () => {
  // 1 raw atom below original quote rounds adverseDriftBps UP to 1 bps.
  const tiny = checkQuoteDrift({
    frozenMinOutRaw: "15000000",
    freshOutRaw: "15999999",
    originalQuotedOutRaw: "16000000",
    maxAdverseDriftBps: 0,
  });
  assert.equal(tiny.ok, false);
  assert.equal(tiny.status, "adverse_drift_exceeded");
  assert.equal(tiny.adverseDriftBps, 1);
  assert.equal(tiny.refusal?.code, "QUOTE_DRIFT_BELOW_MINIMUM");
});

test("checkSimulatedOutput enforces both frozen minimum and 1% below-quote refusal", () => {
  // Exactly 1.00% below quote (16_000_000 -> 15_840_000) with frozen min 15_800_000 passes
  const edgeOk = assertSimulatedOutput({
    quotedOutRaw: "16000000",
    frozenMinOutRaw: "15800000",
    simulatedOutRaw: "15840000",
  });
  assert.equal(edgeOk.ok, true);
  assert.equal(edgeOk.belowQuoteBps, 100);

  // 1 raw unit below 1% threshold (15_839_999) MUST be refused even though it beats frozen min
  const tooLowVsQuote = checkSimulatedOutput({
    quotedOutRaw: "16000000",
    frozenMinOutRaw: "15800000",
    simulatedOutRaw: "15839999",
  });
  assert.equal(tooLowVsQuote.ok, false);
  assert.equal(tooLowVsQuote.belowQuoteBps, 101);
  assert.equal(tooLowVsQuote.refusal?.code, "SIMULATION_OUTPUT_TOO_LOW");

  assert.throws(
    () =>
      assertSimulatedOutput({
        quotedOutRaw: "16000000",
        frozenMinOutRaw: "15800000",
        simulatedOutRaw: "15839999",
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "SIMULATION_OUTPUT_TOO_LOW",
  );

  // Within 1% of quote (0.6% below) but below frozen minimum (0.5% slippage) MUST be refused
  assert.throws(
    () =>
      assertSimulatedOutput({
        quotedOutRaw: "16000000",
        frozenMinOutRaw: "15920000",
        simulatedOutRaw: "15904000",
      }),
    (err: unknown) =>
      isSwapRefusalError(err) &&
      err.code === "SIMULATION_OUTPUT_TOO_LOW" &&
      err.refusal.code === "SIMULATION_OUTPUT_TOO_LOW" &&
      err.refusal.shortfallRaw === "16000",
  );
});

test("recheckProposalQuoteDrift queries keyless client, enforces allow-list, and checks frozen minimum", async () => {
  const policy = parseSwapGate(s1Gate);
  const freshQuote: JupiterQuoteResponse = {
    ...directQuote,
    outAmount: "31900000",
  };
  const client = createJupiterClient({
    policy,
    minIntervalMs: 0,
    fetch: async () => new Response(JSON.stringify(freshQuote), { status: 200 }),
  });

  const recheck = await recheckProposalQuoteDrift(
    { client, policy },
    {
      sellMint: USDC_MINT,
      buyMint: "SOL",
      sellAmountRaw: "2000000",
      frozenMinOutRaw: "31952217",
      originalQuotedOutRaw: "32438799",
      slippageBps: 150,
      buyDecimals: 9,
    },
  );
  assert.equal(recheck.drift.ok, false);
  assert.equal(recheck.drift.status, "below_frozen_minimum");
  assert.equal(recheck.drift.shortfallBelowFrozenMinRaw, "52217");
  assert.deepEqual(recheck.routeLabels, ["1DEX"]);
});
