/**
 * Contracts core v1.4: non-terminal `notObserved` settlement state (`SettlementV14`),
 * `SettlementBaseline` / `SettlementOptions`, two-endpoint verified signature/transaction history
 * on `Rpc` / `RpcHelpers`, `PriorityFeeOptions` / `PriorityFeeBounds`, `TransactionExpiredError`,
 * `ConfirmationClassification`, and `WriteBuilderOptions`. Every v1 to v1.3 test runs unchanged.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import {
  ConfirmationClassificationSchema,
  PriorityFeeBoundsSchema,
  SETTLEMENT_STATES,
  SETTLEMENT_STATES_V14,
  SettlementBaselineSchema,
  SettlementNotObservedSchema,
  SettlementOptionsSchema,
  SettlementSchema,
  SettlementV14Schema,
  TransactionExpiredDetailsSchema,
  TransactionExpiredError,
  VerifiedSignatureHistorySchema,
  VerifiedTransactionReadSchema,
  isTransactionExpiredError,
} from "@opensquadron/contracts";
import type {
  ConfirmationClassification,
  PerpsVenue,
  PriorityFeeBounds,
  PriorityFeeOptions,
  Rpc,
  RpcClient,
  Settlement,
  SettlementBaseline,
  SettlementOptions,
  SettlementV14,
  VerifiedSignatureHistory,
  VerifiedTransactionRead,
  WriteBuilderOptions,
} from "@opensquadron/contracts";
import { PACKAGE_ROOT, staleFiles } from "./generate.ts";

const FIXTURES = join(PACKAGE_ROOT, "fixtures", "core", "v1-4");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const manifest = readJson(join(FIXTURES, "index.json")) as Record<string, string>;

const V14_SCHEMAS = {
  SettlementV14: SettlementV14Schema,
  SettlementBaseline: SettlementBaselineSchema,
  VerifiedSignatureHistory: VerifiedSignatureHistorySchema,
  VerifiedTransactionRead: VerifiedTransactionReadSchema,
  PriorityFeeBounds: PriorityFeeBoundsSchema,
  ConfirmationClassification: ConfirmationClassificationSchema,
} as const satisfies Record<string, z.ZodType>;

function fixture<T>(file: string): T {
  const shape = manifest[file] ?? "";
  const many = shape.endsWith("[]");
  const name = (many ? shape.slice(0, -2) : shape) as keyof typeof V14_SCHEMAS;
  const schema: z.ZodType = V14_SCHEMAS[name];
  assert.ok(schema, `unknown schema ${shape}`);
  const value = readJson(join(FIXTURES, file));
  const parsed = (many ? z.array(schema) : schema).parse(value);
  assert.deepEqual(parsed, value, `${file}: fixture carries keys the schema does not declare`);
  return parsed as T;
}

test("v1.4 fixtures validate against their schemas without dropping keys", () => {
  assert.deepEqual(Object.keys(manifest).sort(), [
    "confirmation-classifications.json",
    "priority-fee-bounds.json",
    "settlement-baselines.json",
    "settlements.json",
    "verified-history.json",
    "verified-transactions.json",
  ]);
  for (const file of Object.keys(manifest)) fixture(file);
  assert.deepEqual(staleFiles(), []);
});

test("v1.4: SettlementV14 adds non-terminal notObserved while v1 Settlement stays intact", () => {
  assert.equal(SETTLEMENT_STATES.length, 5);
  assert.deepEqual(SETTLEMENT_STATES_V14, [...SETTLEMENT_STATES, "notObserved"]);
  const rows = fixture<SettlementV14[]>("settlements.json");
  const [withReason, withoutReason, filled] = rows;
  assert.ok(withReason && withoutReason && filled);
  assert.equal(withReason.state, "notObserved");
  assert.equal(SettlementSchema.safeParse(withReason).success, false, "v1 Settlement keeps its 5 states");
  assert.equal(SettlementNotObservedSchema.safeParse(withReason).success, true);
  assert.equal(SettlementNotObservedSchema.safeParse(withoutReason).success, true);
  assert.equal(SettlementV14Schema.safeParse(filled).success, true);
  // notObserved must always be retryable: true.
  assert.equal(
    SettlementNotObservedSchema.safeParse({ state: "notObserved", request: withReason.request, retryable: false }).success,
    false,
  );
  // Existing Settlement values remain assignable to SettlementV14.
  const v1: Settlement = { state: "filled" };
  const asV14: SettlementV14 = v1;
  assert.equal(asV14.state, "filled");
});

test("v1.4: SettlementBaseline and SettlementOptions parse and fit PerpsVenue.settlement", () => {
  const baselines = fixture<SettlementBaseline[]>("settlement-baselines.json");
  assert.equal(baselines.length, 2);
  assert.equal(baselines[0]!.positionState, null);
  assert.equal(baselines[1]!.positionState?.sizeUsdRaw, "11000000");
  const opts: SettlementOptions = { baseline: baselines[0] };
  assert.deepEqual(SettlementOptionsSchema.parse(opts), opts);
  assert.equal(
    SettlementBaselineSchema.safeParse({ ...baselines[1], positionState: { ...baselines[1]!.positionState, sizeUsdRaw: 11000000 } }).success,
    false,
  );
  // Existing 3-argument settlement implementations remain assignable to PerpsVenue['settlement'].
  const legacySettlement: PerpsVenue["settlement"] = async (_c, _t, _sig) => ({ state: "filled" });
  const baselineSettlement: PerpsVenue["settlement"] = async (_c, _t, _sig, _o) => ({
    state: "notObserved",
    request: baselines[0]!.position,
    retryable: true,
  });
  assert.equal(typeof legacySettlement, "function");
  assert.equal(typeof baselineSettlement, "function");
});

test("v1.4: verified history and transaction shapes validate and remain additive on Rpc", () => {
  const histories = fixture<VerifiedSignatureHistory[]>("verified-history.json");
  assert.equal(histories[0]!.read.match, true);
  assert.equal(histories[0]!.signatures.length, 2);
  assert.equal(histories[1]!.read.match, false);
  assert.deepEqual(histories[1]!.signatures, []);

  const txs = fixture<VerifiedTransactionRead[]>("verified-transactions.json");
  assert.equal(txs[0]!.read.match, true);
  assert.ok(txs[0]!.transaction);
  assert.equal(txs[1]!.read.match, false);
  assert.equal(txs[1]!.transaction, null);

  // Additive: history methods are optional on both Rpc and RpcClient, so v1.3 implementers stay assignable.
  const minimalRpc: Pick<Rpc, "endpoint" | "getSignaturesForAddressVerified" | "getTransactionVerified"> = {
    endpoint: "https://rpc.example/",
  };
  assert.equal(minimalRpc.getSignaturesForAddressVerified, undefined);
  type V13Client = Omit<RpcClient, "getSignaturesForAddressVerified" | "getTransactionVerified">;
  type V13StillAssignable = V13Client extends RpcClient ? true : false;
  type ClientHistoryOptional = undefined extends RpcClient["getSignaturesForAddressVerified"] ? true : false;
  type ClientTxOptional = undefined extends RpcClient["getTransactionVerified"] ? true : false;
  type ClientHistoryShape = NonNullable<RpcClient["getSignaturesForAddressVerified"]> extends (...args: never[]) => Promise<VerifiedSignatureHistory> ? true : false;
  type ClientTxShape = NonNullable<RpcClient["getTransactionVerified"]> extends (...args: never[]) => Promise<VerifiedTransactionRead> ? true : false;
  const _checks: [V13StillAssignable, ClientHistoryOptional, ClientTxOptional, ClientHistoryShape, ClientTxShape] = [true, true, true, true, true];
  assert.deepEqual(_checks, [true, true, true, true, true]);
});

test("v1.4: priority fee options, WriteBuilderOptions, ConfirmationClassification, and TransactionExpiredError", () => {
  const bounds = fixture<PriorityFeeBounds[]>("priority-fee-bounds.json");
  assert.equal(bounds.length, 2);
  const feeOpts: PriorityFeeOptions = { floorMicroLamports: 10_000n, ceilingMicroLamports: "50000" };
  const builderOpts: WriteBuilderOptions = { priorityFee: feeOpts, maxPriorityFeeLamports: 5_000_000n };
  assert.equal(builderOpts.priorityFee?.ceilingMicroLamports, "50000");

  const classifications = fixture<ConfirmationClassification[]>("confirmation-classifications.json");
  assert.deepEqual(classifications.map((c) => c.state), ["confirmed", "failed", "expired", "pending"]);

  const expiredEntry = classifications[2]!;
  assert.equal(expiredEntry.state, "expired");
  const details = {
    signature: expiredEntry.signature,
    lastValidBlockHeight: expiredEntry.lastValidBlockHeight,
    blockHeight: expiredEntry.blockHeight,
    endpoint: "https://rpc-primary.example/",
  };
  assert.deepEqual(TransactionExpiredDetailsSchema.parse(details), details);

  const err = new TransactionExpiredError(details);
  assert.equal(isTransactionExpiredError(err), true);
  assert.equal(isTransactionExpiredError(new Error("other")), false);
  assert.equal(err.code, "TX_EXPIRED");
  assert.equal(err.safeToRebuild, true);
  assert.equal(err.resendAllowed, false);
  assert.equal(err.action, "rebuild_with_fresh_blockhash");
  assert.equal(err.signature, details.signature);
  assert.equal(err.lastValidBlockHeight, details.lastValidBlockHeight);
  assert.equal(err.blockHeight, details.blockHeight);
  assert.equal(err.endpoint, details.endpoint);
});
