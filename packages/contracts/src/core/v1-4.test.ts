/**
 * Contracts core v1.4: optional `counterparty` leg on `perp.open`/`perp.close` and optional
 * `rentRecipient` on `perp.account`. Additive only: every v1 to v1.3 fixture and test parses unchanged.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DecodedActionSchema, DecodedActionV13Schema } from "@opensquadron/contracts";
import type { DecodedAction } from "@opensquadron/contracts";
import { PACKAGE_ROOT, staleFiles } from "./generate.ts";

const ADDR_A = "8L7S8A6CjA2SwUGiqsRN2414rC7GuQuTD2mS9Gb2sE9A";
const ADDR_B = "AqfXa9tLXLvSz86CagpJtTo6Zy93fu65cZfdJLkHVpKy";
const ADDR_V = "72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J";

test("v1.4 perp.open and perp.close accept optional counterparty { account, side }", () => {
  const openBase: DecodedAction = {
    kind: "perp.open",
    venue: "percolator",
    market: "BTC",
    side: "short",
    sizeBase: "0.0001",
    limitPrice: "50684.1",
    settle: "sync",
    account: ADDR_A,
  };
  assert.deepEqual(DecodedActionSchema.parse(openBase), openBase);

  const openWithCp: DecodedAction = {
    ...openBase,
    counterparty: { account: ADDR_B, side: "long" },
  };
  assert.deepEqual(DecodedActionSchema.parse(openWithCp), openWithCp);
  assert.deepEqual(DecodedActionV13Schema.parse(openWithCp), openWithCp);

  const closeWithCp: DecodedAction = {
    ...openBase,
    kind: "perp.close",
    counterparty: { account: ADDR_B, side: "long" },
  };
  assert.deepEqual(DecodedActionSchema.parse(closeWithCp), closeWithCp);

  assert.equal(DecodedActionSchema.safeParse({ ...openBase, counterparty: { account: ADDR_B } }).success, false);
  assert.equal(DecodedActionSchema.safeParse({ ...openBase, counterparty: { account: ADDR_B, side: "flat" } }).success, false);
  assert.equal(DecodedActionSchema.safeParse({ ...openBase, counterparty: { account: "not-base58!", side: "long" } }).success, false);
});

test("v1.4 perp.account accepts optional rentRecipient Address", () => {
  const createBase: DecodedAction = {
    kind: "perp.account",
    venue: "percolator",
    op: "create",
    account: ADDR_A,
  };
  assert.deepEqual(DecodedActionSchema.parse(createBase), createBase);

  const closeWithRecipient: DecodedAction = {
    kind: "perp.account",
    venue: "percolator",
    op: "close",
    account: ADDR_A,
    rentRecipient: ADDR_V,
  };
  assert.deepEqual(DecodedActionSchema.parse(closeWithRecipient), closeWithRecipient);
  assert.deepEqual(DecodedActionV13Schema.parse(closeWithRecipient), closeWithRecipient);

  assert.equal(DecodedActionSchema.safeParse({ ...closeWithRecipient, rentRecipient: "bad!" }).success, false);
});

test("v1.4 JSON Schema marks counterparty and rentRecipient optional with closed objects", () => {
  assert.deepEqual(staleFiles(), []);
  const schema = JSON.parse(readFileSync(join(PACKAGE_ROOT, "schema", "core", "DecodedAction.json"), "utf8")) as {
    oneOf: Array<{
      properties: Record<string, { const?: string; enum?: string[]; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean; $ref?: string }>;
      required: string[];
    }>;
  };
  const perpTrade = schema.oneOf.find((v) => v.properties.kind?.enum?.includes("perp.open"));
  assert.ok(perpTrade);
  assert.equal(perpTrade.required.includes("counterparty"), false);
  assert.deepEqual(perpTrade.properties.counterparty, {
    type: "object",
    properties: {
      account: { $ref: "Address.json" },
      side: { $ref: "Side.json" },
    },
    required: ["account", "side"],
    additionalProperties: false,
  });

  const perpAccount = schema.oneOf.find((v) => v.properties.kind?.const === "perp.account");
  assert.ok(perpAccount);
  assert.equal(perpAccount.required.includes("rentRecipient"), false);
  assert.deepEqual(perpAccount.properties.rentRecipient, { $ref: "Address.json" });
});
