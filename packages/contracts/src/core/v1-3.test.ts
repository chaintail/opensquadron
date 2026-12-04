/**
 * Contracts core v1.3: the verified-read hash, the registered sign schemas, the opt-in trade action and its
 * wording key, the briefing and paired-client contracts, and the position fields. Every v1 to v1.2 test runs unchanged.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import {
  ACTION_KINDS,
  ACTION_KINDS_V13,
  ACTION_WORDING_KEYS_V13,
  BRIEFING_BLOCKS,
  CORE_SCHEMAS,
  CORE_SCHEMA_NAMES,
  DecodedActionSchema,
  DecodedActionV13Schema,
  PAIRED_CLIENT_SCOPES,
  PairedClientListSchema,
  PerpPositionSchema,
  SIGN_ACTIONS,
  SignIntentSchema,
  VERIFIED_DATA_HASH_DESCRIPTION,
  VerifiedDataHashSchema,
  VerifiedReadSchema,
  WORDING_KEYS,
  WORDING_KEYS_V13,
  WordingTableSchema,
  verifiedDataHash,
  verifiedReadPreimage,
} from "@opensquadron/contracts";
import type { Briefing, CoreSchemaName, PairedClient, PairedClientScope, PerpPosition, PerpTradeAction } from "@opensquadron/contracts";
import { AGENT_RUN_STATUSES, MCP_SCOPES } from "@opensquadron/contracts/agentic";
import type { McpScope } from "@opensquadron/contracts/agentic";
import { PACKAGE_ROOT, staleFiles } from "./generate.ts";

const FIXTURES = join(PACKAGE_ROOT, "fixtures", "core", "v1-3");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const manifest = readJson(join(FIXTURES, "index.json")) as Record<string, string>;

function fixture<T>(file: string): T {
  const shape = manifest[file] ?? "";
  const many = shape.endsWith("[]");
  const schema: z.ZodType = CORE_SCHEMAS[(many ? shape.slice(0, -2) : shape) as CoreSchemaName];
  assert.ok(schema, `unknown schema ${shape}`);
  const value = readJson(join(FIXTURES, file));
  const parsed = (many ? z.array(schema) : schema).parse(value);
  assert.deepEqual(parsed, value, `${file}: fixture carries keys the schema does not declare`);
  return parsed as T;
}

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const scopesMatch: Same<PairedClientScope, McpScope> = true;

test("v1.3 fixtures validate against their schemas", () => {
  assert.deepEqual(Object.keys(manifest).sort(), ["briefing.json", "paired-clients.json", "positions.json", "sign-intents.json", "trade-actions.json"]);
  for (const file of Object.keys(manifest)) fixture(file);
});

test("verified-read hash is SHA-256 of the existence tag and the data", async () => {
  assert.equal(await verifiedDataHash(null), createHash("sha256").update(Buffer.from([0])).digest("hex"));
  assert.equal(await verifiedDataHash(null), "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d");
  const data = Uint8Array.from([7, 0, 255, 1]);
  assert.deepEqual([...verifiedReadPreimage(data)], [1, 7, 0, 255, 1]);
  assert.deepEqual([...verifiedReadPreimage(null)], [0]);
  assert.equal(await verifiedDataHash(data), createHash("sha256").update(Buffer.from([1, 7, 0, 255, 1])).digest("hex"));
  // An existing empty account and a missing account hash differently.
  assert.notEqual(await verifiedDataHash(new Uint8Array()), await verifiedDataHash(null));
  // The untagged hash of the data is not the verified-read hash.
  assert.notEqual(await verifiedDataHash(data), createHash("sha256").update(data).digest("hex"));
  assert.ok(VerifiedDataHashSchema.safeParse(await verifiedDataHash(data)).success);
  const generated = readJson(join(PACKAGE_ROOT, "schema", "core", "VerifiedRead.json")) as {
    properties: { accounts: { items: { properties: { dataHash: { description: string } } } } };
  };
  assert.equal(generated.properties.accounts.items.properties.dataHash.description, VERIFIED_DATA_HASH_DESCRIPTION);
  assert.equal(z.toJSONSchema(VerifiedReadSchema).type, "object");
});

test("SignAction and SignIntent are registered and generated", () => {
  for (const name of ["SignAction", "SignIntent"] as const) {
    assert.ok(CORE_SCHEMA_NAMES.includes(name), name);
    assert.ok(readJson(join(PACKAGE_ROOT, "schema", "core", `${name}.json`)));
  }
  assert.equal(CORE_SCHEMAS.SignIntent, SignIntentSchema);
  assert.deepEqual(CORE_SCHEMAS.SignAction.options, [...SIGN_ACTIONS]);
  assert.ok(!SignIntentSchema.safeParse({ action: "approve", multisig: "11111111111111111111111111111111", vaultIndex: null, transactionIndex: null, payloadHash: "AB" }).success);
  assert.deepEqual(staleFiles(), []);
});

test("perp.trade is a v1.3 kind outside DecodedAction, with an optional wording key", () => {
  const [buy] = fixture<PerpTradeAction[]>("trade-actions.json");
  assert.ok(buy);
  assert.ok(!DecodedActionSchema.safeParse(buy).success, "DecodedAction keeps its v1 kinds");
  assert.ok(DecodedActionV13Schema.safeParse(buy).success);
  assert.ok(!DecodedActionV13Schema.safeParse({ ...buy, mode: "open" }).success);
  assert.ok(!DecodedActionV13Schema.safeParse({ ...buy, maxSizeBase: 0.07 }).success);
  assert.equal(ACTION_KINDS.length, 14);
  assert.deepEqual(ACTION_KINDS_V13, [...ACTION_KINDS, "perp.trade"]);
  assert.deepEqual(WORDING_KEYS_V13, [...WORDING_KEYS, ...ACTION_WORDING_KEYS_V13]);
  const table = Object.fromEntries(WORDING_KEYS.map((k) => [k, { title: k, lines: [] }]));
  assert.ok(WordingTableSchema.safeParse(table).success, "a v1 table still parses");
  assert.ok(WordingTableSchema.safeParse({ ...table, "perp.trade": { title: "Trade", lines: [] } }).success);
  assert.ok(!WordingTableSchema.safeParse({ ...table, "perp.trade": { title: "", lines: [] } }).success);
  assert.ok(!WordingTableSchema.safeParse({ ...table, extra: { title: "x", lines: [] } }).success);
});

test("briefing has the five blocks in order and every row links somewhere", () => {
  const b = fixture<Briefing>("briefing.json");
  assert.deepEqual(BRIEFING_BLOCKS, ["nav", "changes", "breaches", "pending", "agent"]);
  for (const row of [...b.changes, ...b.breaches, ...b.pending, ...b.agent]) assert.ok(row.link.to);
  assert.ok(CORE_SCHEMAS.Briefing.safeParse({ ...b, previousAt: null, nav: { ...b.nav, changeUsd: null }, summary: null }).success, "first briefing");
  assert.ok(!CORE_SCHEMAS.Briefing.safeParse({ ...b, nav: { ...b.nav, navUsd: 1290.42 } }).success);
  for (const status of AGENT_RUN_STATUSES) {
    assert.ok(CORE_SCHEMAS.BriefingAgentRow.safeParse({ ...b.agent[0], status }).success, status);
  }
});

test("paired clients use the MCP scope names", () => {
  assert.equal(scopesMatch, true);
  assert.deepEqual([...PAIRED_CLIENT_SCOPES], [...MCP_SCOPES]);
  const clients = fixture<PairedClient[]>("paired-clients.json");
  assert.ok(PairedClientListSchema.safeParse(clients).success);
  assert.ok(!PairedClientListSchema.safeParse([{ ...clients[0], scopes: [] }]).success);
  assert.ok(!PairedClientListSchema.safeParse([{ ...clients[0], scopes: ["admin"] }]).success);
});

test("positions carry equity, fees and collateral mint as optional exact fields", () => {
  const v1 = readJson(join(PACKAGE_ROOT, "fixtures", "core", "positions.json")) as PerpPosition[];
  for (const p of v1) assert.deepEqual(PerpPositionSchema.parse(p), p, "v1 positions parse unchanged");
  for (const p of fixture<PerpPosition[]>("positions.json")) {
    assert.ok(p.collateralMint && p.equityUsd && p.accruedFeesUsd);
    // equityUsd = collateralUsd + unrealizedPnlUsd - accruedFeesUsd, exact in units of 10^-6.
    const micro = (s: string): bigint => {
      const [whole = "0", frac = ""] = s.replace("-", "").split(".");
      const v = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0").slice(0, 6));
      return s.startsWith("-") ? -v : v;
    };
    assert.equal(micro(p.equityUsd), micro(p.collateralUsd) + micro(p.unrealizedPnlUsd) - micro(p.accruedFeesUsd));
  }
  const [jup] = fixture<PerpPosition[]>("positions.json");
  assert.ok(!PerpPositionSchema.safeParse({ ...jup, equityUsd: 264.63 }).success);
});
