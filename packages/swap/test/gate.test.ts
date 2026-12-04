import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertDecodedVenuesAllowed,
  assertRouteAllowed,
  assertSwapInstructionProgramsAllowed,
  checkRouteAllowList,
  isSwapRefusalError,
  parseSwapGate,
} from "../src/index.ts";
import type { JupiterQuoteResponse, JupiterSwapInstructionsResponse } from "../src/index.ts";

function readRepoJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8")) as T;
}

const s1Gate = readRepoJson<Record<string, unknown>>("proof/gates/s1.json");
const directQuote = readRepoJson<JupiterQuoteResponse>("tools/gates/s1/receipts/quote-direct.json");
const routedQuote = readRepoJson<JupiterQuoteResponse>("tools/gates/s1/receipts/quote-routed.json");
const directSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-direct.json");
const routedSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-routed.json");

test("parseSwapGate reads proof/gates/s1.json and extracts the G-S1 DEX allow-list", () => {
  const policy = parseSwapGate(s1Gate);
  assert.equal(policy.gate, "G-S1");
  assert.equal(policy.host, "lite-api.jup.ag");
  assert.equal(policy.baseUrl, "https://lite-api.jup.ag");
  assert.equal(policy.quotePath, "/swap/v1/quote");
  assert.equal(policy.swapInstructionsPath, "/swap/v1/swap-instructions");
  assert.equal(policy.keyNeeded, false);
  assert.equal(policy.recommendedHeapBytes, 262_144);
  assert.deepEqual([...policy.allowedLabels].sort(), ["1DEX", "Byreal", "Raydium CLMM"]);
  assert.equal(policy.allowedProgramIds.has("DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm"), true);
  assert.equal(policy.allowedProgramIds.has("REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2"), true);
  assert.equal(policy.allowedProgramIds.has("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"), true);
});

test("parseSwapGate fails closed on missing, failed, simulated, keyed, or empty gate evidence", () => {
  const cases: Array<[string, unknown]> = [
    ["missing", null],
    ["wrong gate", { ...s1Gate, gate: "G-J1" }],
    ["failed status", { ...s1Gate, status: "FAIL" }],
    ["skipped status", { ...s1Gate, status: "skipped" }],
    ["simulation evidence", { ...s1Gate, kind: "simulation" }],
    ["keyed jupiter host", { ...s1Gate, jupiter: { ...(s1Gate.jupiter as object), host: "api.jup.ag" } }],
    ["keyNeeded true", { ...s1Gate, jupiter: { ...(s1Gate.jupiter as object), keyNeeded: true } }],
    ["empty dexProgramsPassed", { ...s1Gate, dexProgramsPassed: [] }],
  ];
  for (const [name, doc] of cases) {
    assert.throws(
      () => parseSwapGate(doc),
      (err: unknown) => isSwapRefusalError(err) && err.code === "GATE_UNAVAILABLE",
      `expected GATE_UNAVAILABLE for ${name}`,
    );
  }
});

test("parseSwapGate excludes any DEX that also appears in dexProgramsFailed", () => {
  const withFailure = {
    ...s1Gate,
    dexProgramsFailed: [
      {
        programId: "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm",
        label: "1DEX",
      },
    ],
  };
  const policy = parseSwapGate(withFailure);
  assert.equal(policy.allowedLabels.has("1DEX"), false);
  assert.equal(policy.failedLabels.has("1DEX"), true);
  assert.deepEqual([...policy.allowedLabels].sort(), ["Byreal", "Raydium CLMM"]);
});

test("allow-list accepts G-S1 passing direct and routed quotes", () => {
  const policy = parseSwapGate(s1Gate);
  const direct = assertRouteAllowed(directQuote, policy);
  assert.deepEqual(direct.routeLabels, ["1DEX"]);
  assert.deepEqual(direct.allowedProgramIds, ["DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm"]);

  const routed = assertRouteAllowed(routedQuote, policy);
  assert.deepEqual(routed.routeLabels, ["Byreal", "Raydium CLMM"]);
  assert.deepEqual(routed.allowedProgramIds, [
    "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2",
    "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  ]);
});

test("allow-list refuses routes through a DEX outside G-S1 with typed DEX_NOT_ALLOWED reason", () => {
  const policy = parseSwapGate(s1Gate);

  const disallowedSingle: JupiterQuoteResponse = {
    ...directQuote,
    routePlan: [
      {
        ...directQuote.routePlan[0]!,
        swapInfo: { ...directQuote.routePlan[0]!.swapInfo, label: "Meteora DLMM" },
      },
    ],
  };
  const check = checkRouteAllowList(disallowedSingle, policy);
  assert.equal(check.ok, false);
  assert.equal(check.refusal?.code, "DEX_NOT_ALLOWED");
  assert.deepEqual(check.refusal?.disallowedDexes, ["Meteora DLMM"]);
  assert.deepEqual(check.refusal?.routeLabels, ["Meteora DLMM"]);
  assert.deepEqual([...(check.refusal?.allowedDexes ?? [])].sort(), ["1DEX", "Byreal", "Raydium CLMM"]);

  assert.throws(
    () => assertRouteAllowed(disallowedSingle, policy),
    (err: unknown) =>
      isSwapRefusalError(err) &&
      err.code === "DEX_NOT_ALLOWED" &&
      err.refusal.code === "DEX_NOT_ALLOWED" &&
      err.refusal.disallowedDexes.includes("Meteora DLMM"),
  );

  // Mixed route: one allowed hop + one disallowed hop must still be refused.
  const mixedRoute: JupiterQuoteResponse = {
    ...routedQuote,
    routePlan: [
      routedQuote.routePlan[0]!,
      {
        ...routedQuote.routePlan[1]!,
        swapInfo: { ...routedQuote.routePlan[1]!.swapInfo, label: "Whirlpool" },
      },
    ],
  };
  assert.throws(
    () => assertRouteAllowed(mixedRoute, policy),
    (err: unknown) =>
      isSwapRefusalError(err) &&
      err.code === "DEX_NOT_ALLOWED" &&
      err.refusal.code === "DEX_NOT_ALLOWED" &&
      err.refusal.disallowedDexes.length === 1 &&
      err.refusal.disallowedDexes[0] === "Whirlpool",
  );

  // Empty route refused.
  assert.throws(
    () => assertRouteAllowed({ routePlan: [] }, policy),
    (err: unknown) => isSwapRefusalError(err) && err.code === "DEX_NOT_ALLOWED",
  );
});

test("program-account and decoded-venue allow-list checks pass G-S1 receipts and reject tampered DEXes", () => {
  const policy = parseSwapGate(s1Gate);

  const directPrograms = assertSwapInstructionProgramsAllowed(
    directSwapIx.swapInstruction!.accounts.map((a) => a.pubkey),
    ["1DEX"],
    policy,
  );
  assert.deepEqual(directPrograms, ["DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm"]);

  const routedPrograms = assertSwapInstructionProgramsAllowed(
    routedSwapIx.swapInstruction!.accounts.map((a) => a.pubkey),
    ["Byreal", "Raydium CLMM"],
    policy,
  );
  assert.deepEqual(routedPrograms, [
    "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2",
    "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  ]);

  // Missing allow-listed program ID in accounts is refused.
  assert.throws(
    () =>
      assertSwapInstructionProgramsAllowed(
        directSwapIx.swapInstruction!.accounts
          .map((a) => a.pubkey)
          .filter((k) => k !== "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm"),
        ["1DEX"],
        policy,
      ),
    (err: unknown) => isSwapRefusalError(err) && err.code === "DEX_NOT_ALLOWED",
  );

  // Decoded IDL venue alias check: OneIntro maps to 1DEX; Whirlpool is refused.
  assertDecodedVenuesAllowed(["OneIntro"], ["1DEX"], policy);
  assertDecodedVenuesAllowed(["Byreal", "Raydium CLMM"], ["Byreal", "Raydium CLMM"], policy);
  assert.throws(
    () => assertDecodedVenuesAllowed(["Whirlpool"], ["Byreal"], policy),
    (err: unknown) => isSwapRefusalError(err) && err.code === "DEX_NOT_ALLOWED",
  );
});
