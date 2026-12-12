import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Address, AssetRef, BuildEnv } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { makeSvm, setupMultisig, createVaultTransaction, propose, approve } from "@opensquadron/testkit";
import {
  buildSwapPlan,
  buildSwapPlanFromQuote,
  COMPUTE_BUDGET_PROGRAM_ID,
  createJupiterClient,
  createSwapPlanner,
  decodeSwapDetails,
  isSwapRefusalError,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  parseSwapGate,
  USDC_MINT,
  WSOL_MINT,
} from "../src/index.ts";
import type {
  JupiterQuoteResponse,
  JupiterSwapInstructionsResponse,
  SwapBuildRequest,
} from "../src/index.ts";

function readRepoJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8")) as T;
}

const s1Gate = readRepoJson<Record<string, unknown>>("proof/gates/s1.json");
const directQuote = readRepoJson<JupiterQuoteResponse>("tools/gates/s1/receipts/quote-direct.json");
const routedQuote = readRepoJson<JupiterQuoteResponse>("tools/gates/s1/receipts/quote-routed.json");
const directSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-direct.json");
const routedSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-routed.json");

const R1_MULTISIG: Address = "3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi";
const R1_VAULT: Address = "72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J";
const R1_TX_PDA: Address = "FPy8V16BuTt1AQBny54aFg1JTDZbeBs7BEnkZhxWTKwS";

const USDC: AssetRef = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };
const SOL: AssetRef = { mint: "SOL", symbol: "SOL", decimals: 9 };

const directV2 = readRepoJson<JupiterQuoteResponse>("packages/swap/test/v2/direct-1dex.json");
const taker = "E7hDQc6VJAJX4fWF5o4PVHttDYZPbNU4XCqTwzMYCxuf";
function v2Request() {
  return baseRequest({ env: { ...r1Env, vault: taker }, maxSlippageBps: 50 });
}
const offline = { minIntervalMs: 0, sleep: async () => {}, now: () => 0 };
const r1Env: BuildEnv = {
  multisig: R1_MULTISIG,
  vault: R1_VAULT,
  vaultIndex: 0,
  transactionIndex: "15",
  transactionPda: R1_TX_PDA,
  ephemeralSigners: [],
  timeLockSec: 60,
};

function baseRequest(overrides: Partial<SwapBuildRequest> = {}): SwapBuildRequest {
  return {
    env: r1Env,
    sell: USDC,
    buy: SOL,
    sellAmount: "2000000",
    maxSlippageBps: 150,
    ...overrides,
  };
}

test("buildSwapPlanFromQuote builds verified InnerPlan from G-S1 routed and direct receipts", () => {
  const policy = parseSwapGate(s1Gate);

  const routed = buildSwapPlanFromQuote({
    policy,
    request: baseRequest({ memo: "rebalance:1" }),
    quote: routedQuote,
    swapInstructions: routedSwapIx,
  });
  assert.equal(routed.plan.vaultIndex, 0);
  assert.equal(routed.plan.ephemeralSigners, 0);
  assert.equal(routed.plan.memo, "rebalance:1");
  assert.equal(routed.plan.instructions.some((ix) => ix.programId === COMPUTE_BUDGET_PROGRAM_ID), false);
  assert.deepEqual(routed.plan.lookupTables, [
    "5A5XJTxSYiFzmYtMiFwjqH9Cu3Lan6wFsjMuLTSjsGLB",
    "FwFUpbw1uxhE2T8RQN3dhW7wvWj4dHAkV5gt39qt79E6",
  ]);
  assert.equal(routed.stripped.computeBudgetCount, 1);
  assert.equal(routed.quotedOutRaw, "32455418");
  assert.equal(routed.frozenMinOutRaw, "31968586");
  assert.deepEqual(routed.dexLabels, ["Byreal", "Raydium CLMM"]);
  assert.equal(routed.plan.actions.length, 1);
  const action = routed.plan.actions[0]!;
  assert.equal(action.kind, "swap");
  if (action.kind === "swap") {
    assert.equal(action.sell.mint, USDC_MINT);
    assert.equal(action.buy.mint, "SOL");
    assert.equal(action.sellAmount, "2");
    assert.equal(action.minBuyAmount, "0.031968586");
    assert.equal(action.route, "Jupiter: USDC > SOL via Byreal, Raydium CLMM");
  }

  const direct = buildSwapPlanFromQuote({
    policy,
    request: baseRequest({ onlyDirectRoutes: true }),
    quote: directQuote,
    swapInstructions: directSwapIx,
  });
  assert.equal(direct.attempt, "direct");
  assert.equal(direct.frozenMinOutRaw, "31952217");
  assert.deepEqual(direct.dexLabels, ["1DEX"]);
  assert.deepEqual(direct.plan.lookupTables, ["EMyPMBawgsAJ528GhvC4yfg96ixZzVeUN892FUospSpr"]);
});

test("buildSwapPlan refuses routes outside the G-S1 DEX allow-list with typed DEX_NOT_ALLOWED reason", async () => {
  const seenUrls: string[] = [];
  const disallowedRouted: JupiterQuoteResponse = {
    ...directV2,
    routePlan: [
      {
        ...directV2.routePlan[0]!,
        swapInfo: { ...directV2.routePlan[0]!.swapInfo, label: "Meteora DLMM" },
      },
    ],
  };
  const disallowedDirect: JupiterQuoteResponse = {
    ...directV2,
    routePlan: [
      {
        ...directV2.routePlan[0]!,
        swapInfo: { ...directV2.routePlan[0]!.swapInfo, label: "Whirlpool" },
      },
    ],
  };

  let swapIxCalls = 0;
  const fetchStub: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.includes("/swap-instructions")) {
      swapIxCalls++;
      return new Response("should not be called", { status: 500 });
    }
    const isDirect = new URL(url).searchParams.get("onlyDirectRoutes") === "true";
    return new Response(JSON.stringify(isDirect ? disallowedDirect : disallowedRouted), { status: 200 });
  };

  await assert.rejects(
    () =>
      buildSwapPlan(
        { gate: s1Gate, clientOptions: { fetch: fetchStub, ...offline } },
        v2Request(),
      ),
    (err: unknown) => {
      assert.equal(isSwapRefusalError(err), true);
      if (!isSwapRefusalError(err)) return false;
      assert.equal(err.code, "DEX_NOT_ALLOWED");
      assert.equal(err.refusal.code, "DEX_NOT_ALLOWED");
      if (err.refusal.code !== "DEX_NOT_ALLOWED") return false;
      assert.deepEqual(err.refusal.disallowedDexes, ["Meteora DLMM"]);
      assert.equal(err.refusal.attempts?.length, 2);
      assert.equal(err.refusal.attempts?.[0]?.mode, "routed");
      assert.equal(err.refusal.attempts?.[0]?.refusalCode, "DEX_NOT_ALLOWED");
      assert.equal(err.refusal.attempts?.[1]?.mode, "direct");
      assert.equal(err.refusal.attempts?.[1]?.refusalCode, "DEX_NOT_ALLOWED");
      return true;
    },
  );
  // Neither request may trigger a separate instruction fetch.
  assert.equal(swapIxCalls, 0);
  assert.equal(seenUrls.length, 2);
});

test("buildSwapPlan falls back to direct routes as the second try when routed try fails", async () => {
  // Case 1: Routed try returns disallowed DEX -> direct second try returns allowed 1DEX -> succeeds.
  const disallowedRouted: JupiterQuoteResponse = {
    ...directV2,
    routePlan: [
      {
        ...directV2.routePlan[0]!,
        swapInfo: { ...directV2.routePlan[0]!.swapInfo, label: "Meteora DLMM" },
      },
    ],
  };

  const calls: string[] = [];
  const fetchFallback: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/swap-instructions")) {
      return new Response(JSON.stringify(directSwapIx), { status: 200 });
    }
    const isDirect = new URL(url).searchParams.get("onlyDirectRoutes") === "true";
    return new Response(JSON.stringify(isDirect ? directV2 : disallowedRouted), { status: 200 });
  };

  const result = await buildSwapPlan(
    { gate: s1Gate, clientOptions: { fetch: fetchFallback, ...offline } },
    v2Request(),
  );
  assert.equal(result.attempt, "direct-fallback");
  assert.deepEqual(result.dexLabels, ["1DEX"]);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0]?.mode, "routed");
  assert.equal(result.attempts[0]?.ok, false);
  assert.equal(result.attempts[0]?.refusalCode, "DEX_NOT_ALLOWED");
  assert.equal(result.attempts[1]?.mode, "direct");
  assert.equal(result.attempts[1]?.ok, true);
  assert.equal(calls.length, 2); // Two complete builds.

  // Case 2: Routed try returns HTTP 400 no route -> direct second try succeeds.
  const fetchNoRouted: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/swap-instructions")) {
      return new Response(JSON.stringify(directSwapIx), { status: 200 });
    }
    const isDirect = new URL(url).searchParams.get("onlyDirectRoutes") === "true";
    if (!isDirect) {
      return new Response(JSON.stringify({ error: "Could not find any route" }), { status: 400 });
    }
    return new Response(JSON.stringify(directV2), { status: 200 });
  };

  const result2 = await buildSwapPlan(
    { gate: s1Gate, clientOptions: { fetch: fetchNoRouted, ...offline } },
    v2Request(),
  );
  assert.equal(result2.attempt, "direct-fallback");
  assert.equal(result2.attempts[0]?.refusalCode, "ROUTE_UNAVAILABLE");
  assert.equal(result2.attempts[1]?.ok, true);
});

test("buildSwapPlanFromQuote refuses tampered binary instruction whose DEX disagrees with allow-list", () => {
  const policy = parseSwapGate(s1Gate);
  // Take directSwapIx (1DEX = tag 48 = 0x30) and replace tag 48 with 17 (Whirlpool, +1 bool byte)
  // Wait: simpler — replace tag 48 (OneIntro, EMPTY) with tag 38 (Meteora DLMM, EMPTY)!
  const bytes = Buffer.from(directSwapIx.swapInstruction!.data, "base64");
  assert.equal(bytes[12], 48); // 8 disc + 4 vec len -> swap variant tag 48
  const tampered = Buffer.from(bytes);
  tampered[12] = 38; // Meteora DLMM (EMPTY layout)
  const tamperedSwapIx: JupiterSwapInstructionsResponse = {
    ...directSwapIx,
    swapInstruction: {
      ...directSwapIx.swapInstruction!,
      data: tampered.toString("base64"),
    },
  };

  assert.throws(
    () =>
      buildSwapPlanFromQuote({
        policy,
        request: baseRequest({ onlyDirectRoutes: true }),
        quote: directQuote,
        swapInstructions: tamperedSwapIx,
      }),
    (err: unknown) =>
      isSwapRefusalError(err) &&
      err.code === "DEX_NOT_ALLOWED" &&
      err.refusal.code === "DEX_NOT_ALLOWED" &&
      err.refusal.disallowedDexes.includes("Meteora DLMM"),
  );
});

test("buildSwapPlanFromQuote enforces minBuyAmount floor and createSwapPlanner returns InnerPlan", async () => {
  const policy = parseSwapGate(s1Gate);
  assert.throws(
    () =>
      buildSwapPlanFromQuote({
        policy,
        request: baseRequest({ minBuyAmount: "31968587" }), // 1 atom above frozen min 31968586
        quote: routedQuote,
        swapInstructions: routedSwapIx,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "MIN_BUY_NOT_MET",
  );

  const planner = createSwapPlanner({
    gate: s1Gate,
    client: { requestCount: () => 0, build: async () => ({quote: routedQuote, swapInstructions: routedSwapIx}) },
  });
  const plan = await planner(baseRequest({ minBuyAmount: "31968586" }));
  assert.equal(plan.vaultIndex, 0);
  assert.equal(plan.actions[0]?.kind, "swap");
});

test("createJupiterClient enforces keyless host, 429 backoff, spacing, and request budget", async () => {
  const sleeps: number[] = [];
  let now = 1_000;
  let attempts = 0;

  const client = createJupiterClient({
    maxRequests: 3,
    maxRetries: 3,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    fetch: async (input, init) => {
      attempts++;
      const url = String(input);
      assert.equal(new URL(url).host, "api.jup.ag");
      const headers = new Headers(init?.headers);
      assert.equal(headers.has("x-api-key"), false);
      if (attempts === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "2" } });
      }
      return new Response(JSON.stringify(directV2), { status: 200 });
    },
  });

  const q1 = await client.build({
    inputMint: USDC_MINT,
    outputMint: WSOL_MINT,
    amount: "2000000",
    slippageBps: 50, taker, wrapAndUnwrapSol: true,
  });
  assert.equal(q1.quote.outAmount, directV2.outAmount);
  assert.equal(client.requestCount(), 2);
  assert.equal(sleeps[0], 2000); // Retry-After: 2s

  // 3rd request succeeds after 2000ms spacing
  now += 200;
  await client.build({
    inputMint: USDC_MINT,
    outputMint: WSOL_MINT,
    amount: "2000000",
    slippageBps: 50, taker, wrapAndUnwrapSol: true,
  });
  assert.equal(client.requestCount(), 3);
  assert.equal(sleeps.includes(1800), true);

  // 4th request exceeds maxRequests budget
  await assert.rejects(
    () =>
      client.build({
        inputMint: USDC_MINT,
        outputMint: WSOL_MINT,
        amount: "2000000",
        slippageBps: 50, taker, wrapAndUnwrapSol: true,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "API_ERROR",
  );
});

test("LiteSVM Squads v4 stores an InnerPlan built by packages/swap cleanly", () => {
  const policy = parseSwapGate(s1Gate);
  const svm = makeSvm({ snapshot: "jupiter" });
  const squad = setupMultisig(svm);
  const vault = squad.vaultPda.toBase58();
  const vaultUsdc = associatedTokenAddress(vault, USDC_MINT, TOKEN_PROGRAM);
  const vaultWsol = associatedTokenAddress(vault, WSOL_MINT, TOKEN_PROGRAM);

  // Re-key the recorded G-S1 direct swap instruction to our fresh LiteSVM vault so Squads
  // vault_transaction_create, proposal_create, and proposal_approve all run end to end offline.
  const r1Usdc = associatedTokenAddress(R1_VAULT, USDC_MINT, TOKEN_PROGRAM);
  const r1Wsol = associatedTokenAddress(R1_VAULT, WSOL_MINT, TOKEN_PROGRAM);
  const remap = (pk: Address): Address =>
    pk === R1_VAULT ? vault : pk === r1Usdc ? vaultUsdc : pk === r1Wsol ? vaultWsol : pk;
  const remapIx = (ix: NonNullable<JupiterSwapInstructionsResponse["swapInstruction"]>) => ({
    ...ix,
    accounts: ix.accounts.map((a) => ({ ...a, pubkey: remap(a.pubkey) })),
  });
  const adaptedSwapIx: JupiterSwapInstructionsResponse = {
    ...directSwapIx,
    setupInstructions: (directSwapIx.setupInstructions ?? []).map(remapIx),
    swapInstruction: remapIx(directSwapIx.swapInstruction!),
    cleanupInstruction: directSwapIx.cleanupInstruction ? remapIx(directSwapIx.cleanupInstruction) : null,
    addressLookupTableAddresses: [],
  };

  const built = buildSwapPlanFromQuote({
    policy,
    request: {
      env: {
        multisig: squad.multisigPda.toBase58(),
        vault,
        vaultIndex: 0,
        transactionIndex: "1",
        transactionPda: Keypair.generate().publicKey.toBase58(),
        ephemeralSigners: [],
        timeLockSec: 0,
      },
      sell: USDC,
      buy: SOL,
      sellAmount: "2000000",
      maxSlippageBps: 150,
      onlyDirectRoutes: true,
    },
    quote: directQuote,
    swapInstructions: adaptedSwapIx,
  });

  const web3Ixs = built.plan.instructions.map(
    (ix) =>
      new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((k) => ({
          pubkey: new PublicKey(k.pubkey),
          isSigner: k.isSigner,
          isWritable: k.isWritable,
        })),
        data: Buffer.from(ix.dataB64, "base64"),
      }),
  );

  const vt = createVaultTransaction(svm, squad, web3Ixs);
  assert.equal(vt.create.ok, true);
  const propRes = propose(svm, squad, vt.idx);
  assert.equal(propRes.ok, true);
  const approveRes = approve(svm, squad, vt.idx);
  assert.equal(approveRes.ok, true);

  // Confirm stored swap instruction still decodes identically.
  const swapIx = built.plan.instructions.find((ix) => ix.programId === JUPITER_AGGREGATOR_PROGRAM_ID)!;
  const decoded = decodeSwapDetails(swapIx, {
    assets: new Map([
      [USDC_MINT, USDC],
      [WSOL_MINT, { mint: WSOL_MINT, symbol: "SOL", decimals: 9 }],
    ]),
    tokenAccounts: new Map([[vaultUsdc, USDC]]),
  });
  assert.ok(decoded);
  assert.equal(decoded.user, vault);
  assert.equal(decoded.minBuyAmountRaw, "31952217");
});
