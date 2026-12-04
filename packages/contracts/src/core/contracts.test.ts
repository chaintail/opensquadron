import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import {
  ACTION_KINDS,
  AddressSchema,
  COMPILE_KINDS,
  CORE_SCHEMAS,
  CompileRequestSchema,
  DATA_HOOKS,
  DETAIL_PANEL_ORDER,
  ExactSchema,
  PROPOSAL_STATUSES,
  PUSH_TYPES,
  U64Schema,
  WORDING_KEYS,
  WordingTableSchema,
  orderPanels,
} from "./index.ts";
import type { CoreSchemaName, Finding, PerpPosition, ProposalView, SquadronSnapshot } from "./index.ts";
import { PACKAGE_ROOT, generatedFiles, staleFiles } from "./generate.ts";
import { coreOpenApi } from "./openapi.ts";

const FIXTURES = join(PACKAGE_ROOT, "fixtures", "core");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** Parses a fixture by its manifest shape and proves zod dropped nothing (no unknown keys). */
function parseFixture(shape: string, value: unknown): unknown {
  const many = shape.endsWith("[]");
  const name = (many ? shape.slice(0, -2) : shape) as CoreSchemaName;
  const schema: z.ZodType = CORE_SCHEMAS[name];
  assert.ok(schema, `unknown schema ${name}`);
  const parsed = (many ? z.array(schema) : schema).parse(value);
  assert.deepEqual(parsed, value, `${shape}: fixture carries keys the schema does not declare`);
  return parsed;
}

const manifest = readJson(join(FIXTURES, "index.json")) as Record<string, string>;
const fixture = <T>(file: string): T => parseFixture(manifest[file] ?? "", readJson(join(FIXTURES, file))) as T;

test("every core fixture validates against its schema", () => {
  assert.deepEqual(Object.keys(manifest).sort(), ["findings.json", "positions.json", "proposals.json", "snapshot.json"]);
  for (const file of Object.keys(manifest)) fixture(file);
});

test("snapshot fixture is a 2-of-3 with an Initiate-only agent", () => {
  const s = fixture<SquadronSnapshot>("snapshot.json");
  const voters = s.members.filter((m) => m.vote);
  assert.equal(s.threshold, 2);
  assert.equal(voters.length, 3);
  const agents = s.members.filter((m) => m.kind === "agent");
  assert.equal(agents.length, 1);
  assert.deepEqual(
    agents.map(({ initiate, vote, execute }) => ({ initiate, vote, execute })),
    [{ initiate: true, vote: false, execute: false }],
  );
});

test("proposal fixtures cover every status and every action kind", () => {
  const ps = fixture<ProposalView[]>("proposals.json");
  assert.equal(ps.length, 8);
  assert.deepEqual(new Set(ps.map((p) => p.status)), new Set(PROPOSAL_STATUSES));
  assert.deepEqual(new Set(ps.flatMap((p) => p.actions.map((a) => a.kind))), new Set(ACTION_KINDS));
  const s = fixture<SquadronSnapshot>("snapshot.json");
  for (const p of ps) {
    assert.equal(p.multisig, s.multisig);
    assert.ok(BigInt(p.index) <= BigInt(s.transactionIndex));
    assert.ok(p.read.match);
  }
});

test("position and finding fixtures have the planned counts", () => {
  assert.equal(fixture<PerpPosition[]>("positions.json").length, 3);
  assert.equal(fixture<Finding[]>("findings.json").length, 6);
});

test("generated JSON Schema and OpenAPI are current and byte-stable", () => {
  assert.deepEqual(staleFiles(), []);
  assert.deepEqual([...generatedFiles()], [...generatedFiles()]);
});

test("every JSON Schema reference resolves", () => {
  const files = generatedFiles();
  const names = new Set([...files.keys()].map((p) => p.split("/").pop()));
  for (const [path, content] of files) {
    if (!path.endsWith(".json")) continue;
    for (const m of content.matchAll(/"\$ref": "([^"]+)"/g)) {
      const target = m[1] ?? "";
      if (target.startsWith("#/$defs/")) assert.ok(target.slice(8) in CORE_SCHEMAS, `${path}: ${target}`);
      else assert.ok(names.has(target), `${path}: ${target}`);
    }
  }
});

test("OpenAPI lists the core routes of section 4.3 and every reference resolves", () => {
  const doc = coreOpenApi() as { paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, unknown> } };
  const routes = Object.entries(doc.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`));
  assert.deepEqual(routes.sort(), [
    "DELETE /v1/devices/{id}",
    "GET /v1/health",
    "GET /v1/market/calls",
    "GET /v1/market/global",
    "GET /v1/market/history",
    "GET /v1/market/pools",
    "GET /v1/market/prices",
    "GET /v1/squadrons/{multisig}/health",
    "GET /v1/squadrons/{multisig}/overview",
    "GET /v1/squadrons/{multisig}/positions",
    "GET /v1/squadrons/{multisig}/proposals/{index}/intel",
    "GET /v1/squadrons/{multisig}/risk",
    "POST /v1/compile",
    "POST /v1/devices",
    "POST /v1/rpc",
    "POST /v1/session",
  ]);
  for (const m of JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)) {
    assert.ok((m[1] ?? "") in doc.components.schemas, m[1]);
  }
});

test("exact decimals, u64 and addresses reject what they must", () => {
  for (const ok of ["0", "1", "-1.5", "138.20", "0.000001"]) assert.ok(ExactSchema.safeParse(ok).success, ok);
  for (const bad of ["", "1e3", "+1", "01", "1.", ".5", "NaN", " 1"]) assert.ok(!ExactSchema.safeParse(bad).success, bad);
  assert.ok(!ExactSchema.safeParse(1.5).success);
  assert.ok(U64Schema.safeParse("18446744073709551615").success);
  assert.ok(!U64Schema.safeParse("18446744073709551616").success);
  assert.ok(!U64Schema.safeParse("-1").success);
  assert.ok(AddressSchema.safeParse("11111111111111111111111111111111").success);
  assert.ok(!AddressSchema.safeParse("0OIl0000000000000000000000000000").success);
});

test("detail panels keep the fixed order", () => {
  assert.deepEqual(DETAIL_PANEL_ORDER, ["venue", "intel", "why"]);
  assert.deepEqual(
    orderPanels([{ id: "why" as const }, { id: "venue" as const }]).map((p) => p.id),
    ["venue", "why"],
  );
});

test("wording keys cover every action kind and push type, and the table is strict", () => {
  assert.equal(new Set(WORDING_KEYS).size, WORDING_KEYS.length);
  assert.equal(WORDING_KEYS.length, ACTION_KINDS.length + PUSH_TYPES.length);
  const table = Object.fromEntries(WORDING_KEYS.map((k) => [k, { title: k, lines: [] }]));
  assert.ok(WordingTableSchema.safeParse(table).success);
  assert.ok(!WordingTableSchema.safeParse({ ...table, extra: { title: "x", lines: [] } }).success);
  const { transfer: _t, ...missing } = table;
  assert.ok(!WordingTableSchema.safeParse(missing).success);
});

test("compile kinds mirror the builders and data hooks name known schemas", () => {
  const kinds = CompileRequestSchema.options.map((o) => o.shape.kind.value);
  assert.deepEqual(kinds, [...COMPILE_KINDS]);
  for (const [hook, { result }] of Object.entries(DATA_HOOKS)) {
    const name = result.replace(/(\[\]|\{\}|\?)$/, "");
    assert.ok(name in CORE_SCHEMAS, `${hook}: ${name}`);
  }
});
