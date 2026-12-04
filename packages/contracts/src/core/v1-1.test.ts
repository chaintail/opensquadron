import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as root from "../index.ts";
import * as byName from "@opensquadron/contracts";
import {
  AGENT_TX_PURPOSES,
  CORE_SCHEMAS,
  LookupTableSchema,
  PREPARED_TX_PURPOSES,
  PerpMarketSchema,
  PerpMarketSideSchema,
  PerpMinimumSchema,
  SimulationWithDiffsSchema,
  TOKEN_PROGRAM_IDS,
  TX_REFUSAL_CODES,
  TokenBalanceSchema,
  TxRefusalCodeSchema,
  TxRefusalSchema,
} from "./index.ts";
import type {
  Address,
  AssertProposalOnly,
  DetailPanelInput,
  PerpMarket,
  PreparedTx,
  RpcClient,
  SignIntent,
  TxCheckResult,
  TxVerifier,
  VerifyOptions,
  VerifyPrepared,
} from "./index.ts";
import { PACKAGE_ROOT } from "./generate.ts";

const usd = (value: string) => ({ value, source: "jupiter" as const, observedAt: 1764806400000, stale: false });
const v1Market: PerpMarket = {
  venue: "jupiter",
  symbol: "SOL",
  mark: usd("138.20"),
  feeBps: 6,
  carryAprPct: usd("-9.5"),
  maxSizeUsd: "1000000",
  minCollateralUsd: "0",
  maxLeverage: "100",
  active: true,
};

test("v1.1: the detail-panel registry is exported from the package root", () => {
  for (const ns of [root, byName] as Record<string, unknown>[]) {
    assert.deepEqual(ns.DETAIL_PANEL_ORDER, ["venue", "intel", "why"]);
    assert.equal(typeof ns.orderPanels, "function");
    assert.ok(ns.DetailPanelInputSchema);
    assert.ok(ns.DetailPanelIdSchema);
  }
  const input: DetailPanelInput = { proposal: {} as DetailPanelInput["proposal"] };
  assert.ok(input);
});

test("v1.1: refusal codes are unique, closed and carried by TxRefusal", () => {
  assert.equal(TX_REFUSAL_CODES.length, 34);
  assert.equal(new Set(TX_REFUSAL_CODES).size, TX_REFUSAL_CODES.length);
  for (const code of TX_REFUSAL_CODES) assert.ok(TxRefusalCodeSchema.safeParse(code).success, code);
  assert.ok(!TxRefusalCodeSchema.safeParse("ok").success);
  assert.ok(TxRefusalSchema.safeParse({ code: "wrongFeePayer", message: "m", instruction: 0, detail: "d" }).success);
  assert.ok(!TxRefusalSchema.safeParse({ code: "wrongFeePayer", message: "m", instruction: -1 }).success);
  for (const p of AGENT_TX_PURPOSES) assert.ok((PREPARED_TX_PURPOSES as readonly string[]).includes(p));
});

test("v1.2: verifier signatures take the intent and accept an implementation with a richer checked transaction", () => {
  interface Richer {
    purpose: PreparedTx["purpose"];
    bytes: Uint8Array;
    size: number;
    version: "legacy" | 0;
    feePayer: Address;
    signers: Address[];
    squads: { index: number; name: "proposal_create"; accounts: Record<string, Address>; decoded: unknown }[];
    prelude: { index: number; programId: Address }[];
    computeBudget: { priorityFeeLamports: string };
    message: unknown;
  }
  const verify = (_p: PreparedTx, _k: Address, _i: SignIntent, _o: VerifyOptions = {}): TxCheckResult<Richer> => ({
    ok: false,
    refusal: { code: "malformed", message: "m" },
  });
  const guard = (_p: PreparedTx, _k: Address, _i: SignIntent, _o: VerifyOptions = {}): Richer => {
    throw new Error("refused");
  };
  const asDefault: VerifyPrepared = verify;
  const guardDefault: AssertProposalOnly = guard;
  const all: TxVerifier = { verifyPrepared: verify, assertPrepared: guard, checkProposalOnly: verify, assertProposalOnly: guard };
  const intent: SignIntent = {
    action: "approve",
    multisig: "11111111111111111111111111111111",
    vaultIndex: 0,
    transactionIndex: "1",
    payloadHash: "0".repeat(64),
  };
  const r = asDefault({} as PreparedTx, "11111111111111111111111111111111", intent);
  assert.equal(r.ok, false);
  assert.equal(typeof guardDefault, "function");
  assert.equal(all.verifyPrepared, verify);
});

test("v1.1: a v1 PerpMarket still parses unchanged; the minimum may be explicitly unknown", () => {
  assert.deepEqual(PerpMarketSchema.parse(v1Market), v1Market);
  const unknownMin: PerpMarket = { ...v1Market, minCollateral: { state: "unknown" } };
  assert.deepEqual(PerpMarketSchema.parse(unknownMin), unknownMin);
  const knownMin: PerpMarket = { ...v1Market, minCollateralUsd: "10", minCollateral: { state: "known", usd: "10" } };
  assert.deepEqual(PerpMarketSchema.parse(knownMin), knownMin);
  assert.deepEqual(PerpMinimumSchema.parse({ state: "unknown" }), { state: "unknown" });
  assert.ok(!PerpMinimumSchema.safeParse({ state: "known" }).success);
  assert.ok(!PerpMinimumSchema.safeParse({ state: "measured", usd: "1" }).success);
});

test("v1.1: PerpMarket carries terms per side and collateral", () => {
  const usdc = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 };
  const sol = { mint: "So11111111111111111111111111111111111111112", symbol: "SOL", decimals: 9 };
  const m: PerpMarket = {
    ...v1Market,
    minCollateral: { state: "unknown" },
    sides: [
      { side: "short", collateral: usdc, feeBps: 6, carryAprPct: usd("-9.5"), maxSizeUsd: "1000000", maxSizeBasis: "remaining", active: true },
      { side: "long", collateral: sol, feeBps: 6, carryAprPct: usd("-4.1"), maxSizeUsd: "5000000", maxSizeBasis: "configured", minCollateral: { state: "unknown" }, active: true },
    ],
  };
  assert.deepEqual(PerpMarketSchema.parse(m), m);
  assert.ok(!PerpMarketSideSchema.safeParse({ ...m.sides?.[0], maxSizeBasis: "estimated" }).success);
  assert.ok(!PerpMarketSideSchema.safeParse({ ...m.sides?.[0], feeBps: 1.5 }).success);
});

test("v1.1: RPC helper data shapes", () => {
  const owner = "11111111111111111111111111111111";
  const balance = { account: owner, mint: owner, owner, tokenProgram: TOKEN_PROGRAM_IDS[1], amount: { ...usd("0"), value: "18446744073709551615", source: "chain" as const, slot: 1 } };
  assert.deepEqual(TokenBalanceSchema.parse(balance), balance);
  for (const bad of ["1.5", "-1", "18446744073709551616"]) {
    assert.ok(!TokenBalanceSchema.safeParse({ ...balance, amount: { ...balance.amount, value: bad } }).success, bad);
  }
  const table = { address: owner, authority: null, deactivationSlot: "18446744073709551615", lastExtendedSlot: 5, lastExtendedSlotStartIndex: 0, addresses: [owner] };
  assert.deepEqual(LookupTableSchema.parse(table), table);
  const sim = { simulation: { err: null, logs: [], slot: 9 }, diffs: [{ account: owner, asset: { mint: "SOL" as const, decimals: 9 }, before: "10", after: "5" }] };
  assert.deepEqual(SimulationWithDiffsSchema.parse(sim), sim);
  const client: Pick<RpcClient, "endpoint"> = { endpoint: "https://rpc.example" };
  assert.ok(client);
});

test("v1.1: new names are registered and every v1 fixture is untouched by them", () => {
  for (const name of ["TxRefusalCode", "TxRefusal", "PerpMinimum", "PerpMarketSide", "ReadingU64", "TokenBalance", "LookupTable", "BalanceDiff", "SimulationWithDiffs"]) {
    assert.ok(name in CORE_SCHEMAS, name);
  }
  const positions = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "core", "positions.json"), "utf8")) as unknown[];
  assert.equal(positions.length, 3);
});
