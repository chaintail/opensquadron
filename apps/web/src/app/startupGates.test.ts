import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { discoveryPlan } from "@opensquadron/squads";
import { createVenueRegistry, VENUE_GATES } from "@opensquadron/venues";
import { makeChainCtx } from "@opensquadron/venue-phoenix/testing";
import type { VenueId } from "@opensquadron/contracts";
import { venueAdapters } from "./venueAdapters.ts";
import { DISCOVERY_GATE, startupGateInputs } from "./startupGates.ts";

const venueIds = Object.keys(VENUE_GATES) as VenueId[];
const repo = new URL("../../../../", import.meta.url);
const path = VENUE_GATES.jupiter.path;
const project = (input: string, file: string = path) => startupGateInputs(name => name === file ? input : null)[file]!;
const projectedDiscovery = (value: unknown) => JSON.parse(project(JSON.stringify(value), DISCOVERY_GATE));

// Keep runtime capabilities identical and healthy on each side of the comparison.
// Exercise the package's real gate reader, with no calls to a chain.
const venues = venueAdapters().map(adapter => ({
  ...adapter,
  status: async () => ({ ok: true, tradable: true, onboarded: true, closePath: true, reasons: [], pins: {} }),
}));
function decision(id: VenueId, text: string | null) {
  const registry = createVenueRegistry({
    venues,
    readGateFile: async name => {
      assert.equal(name, VENUE_GATES[id].path);
      return text;
    },
  });
  return registry.status(makeChainCtx(), id);
}

test("the repository projections consume only four startup gates and preserve all real decisions", async () => {
  const original: Record<string, string> = {};
  const projected = startupGateInputs(file => {
    assert.equal(Object.hasOwn(original, file), false);
    return original[file] = readFileSync(new URL(file, repo), "utf8");
  });
  assert.deepEqual(Object.keys(original).sort(), ["d1", "j1", "p1", "x1b"].map(id => `proof/gates/${id}.json`));
  for (const id of venueIds) {
    const file = VENUE_GATES[id].path;
    assert.deepEqual(await decision(id, projected[file]!), await decision(id, original[file]!));
  }
  const gate = JSON.parse(original[DISCOVERY_GATE]!);
  const clean = JSON.parse(projected[DISCOVERY_GATE]!);
  for (const host of ["unlisted.invalid", ...Object.keys(gate?.endpoints ?? {})]) {
    const endpoint = `https://${host}/`;
    assert.deepEqual(discoveryPlan(clean, endpoint), discoveryPlan(gate, endpoint));
  }
  assert.ok(JSON.stringify(projected).length < JSON.stringify(original).length);
});

test("a missing file stays absent, unreadable inputs stop the build and malformed venue JSON still refuses", async () => {
  const inputs = startupGateInputs(() => null);
  assert.deepEqual(inputs, {});
  assert.equal(discoveryPlan(inputs[DISCOVERY_GATE]).source, "default");
  for (const id of venueIds) {
    const status = await decision(id, inputs[VENUE_GATES[id].path] ?? null);
    assert.equal(status.tradable, false);
    assert.match(status.reasons[0]!, /missing/);
  }
  assert.throws(() => startupGateInputs(() => { throw new Error("denied"); }), /denied/);
  const malformed = "{broken input";
  assert.notEqual(project(malformed), malformed);
  assert.deepEqual(await decision("jupiter", project(malformed)), await decision("jupiter", malformed));
  assert.throws(() => project(malformed, DISCOVERY_GATE), /Invalid discovery gate JSON/);
});

test("identity selection, status, malformed reasons and simulations match the original venue reader", async () => {
  const format = "opensquadron-gate-j1-v2";
  const pass = { gate: "G-J1", status: "PASS" };
  for (const [value, allowed] of [
    [null, false], [false, false], [[], false], ["invalid", false], [{}, false],
    [pass, true], [{ status: "pAsS", format }, true],
    [{ gate: " g-j1 ", task: "p1", format: "wrong", status: "pass" }, true],
    [{ gate: null, task: "J1", format, status: "pass" }, false],
    [{ gate: "", task: "J1", status: "pass" }, false],
    [{ task: "J1", format: "wrong", status: "pass" }, true],
    [{ task: { value: "J1" }, format, status: "pass" }, false],
    [{ gate: "G-P1", task: "G-J1", status: "pass" }, false],
    [{ ...pass, status: " PASS " }, false], [{ ...pass, status: true }, false],
    [{ ...pass, reason: "  " }, false], [{ ...pass, reason: {} }, false],
    [{ ...pass, reason: "checked" }, true], [{ ...pass, kind: "simulation" }, false],
    [{ ...pass, kind: "SIMULATION" }, true], [{ ...pass, status: "skipped", reason: "No observation" }, false],
    [{ ...pass, status: "FAIL", reason: "Market closed" }, false],
  ] as const) {
    const original = JSON.stringify(value);
    const projected = await decision("jupiter", project(original));
    assert.deepEqual(projected, await decision("jupiter", original));
    assert.equal(projected.tradable, allowed);
  }
});

test("operational fields survive, supporting evidence and unused lower-priority identities stay out", () => {
  const extra = { privateRecord: "excluded details" };
  const gate = { gate: "G-J1", status: "pass" };
  const projected = project(JSON.stringify({ ...gate, kind: "live", reason: "checked", task: "other", format: "other",
    endpoints: [extra], logs: extra, receipts: extra, example: extra }));
  assert.deepEqual(JSON.parse(projected), gate);
  assert.ok(!project(JSON.stringify({ gate: extra, task: "G-J1", status: extra, reason: extra })).includes("excluded details"));
});

test("discovery keeps top-level and host-specific order and limits, including zero overrides", () => {
  const decision = { gate: "G-D1", status: "pass", order: ["member-offset", "signature-history"], limits: { maxQueries: 5, maxRank: 4 } };
  const own = { order: ["signature-history"], limits: { cacheTtlMs: 0, maxRank: 0, readBatch: 2 } };
  const value = {
    ...decision, task: "ignored", observations: [{ history: [1, 2, 3] }],
    endpoints: { "rpc.example": { ...own, reports: ["ignored"] }, "https://unused.invalid/?key=excluded": {} },
  };
  const actual = projectedDiscovery(value);
  assert.deepEqual(actual, { ...decision, endpoints: { "rpc.example": own } });
  for (const endpoint of [undefined, "not a url", "https://rpc.example:8899/", "https://other.example"]) {
    assert.deepEqual(discoveryPlan(actual, endpoint), discoveryPlan(value, endpoint));
  }
});

test("discovery validates every section before projecting and preserves the fallback for non-passes", () => {
  const ok = { gate: "G-D1", status: "pass" };
  for (const value of [null, ok, { ...ok, status: "fail", order: 42 }, { ...ok, status: "skipped", endpoints: 42 }]) {
    assert.deepEqual(discoveryPlan(projectedDiscovery(value)), discoveryPlan(value));
  }
  for (const value of [
    [], "wrong", {}, { ...ok, gate: "G-D2", task: "G-D1" }, { ...ok, status: "PASS" },
    { ...ok, status: "fail", kind: "simulation" }, { ...ok, order: [] },
    { ...ok, order: ["member-offset", "member-offset"] }, { ...ok, limits: { maxRank: 256 } },
    { ...ok, limits: { futureLimit: 1 } }, { ...ok, endpoints: [] },
    { ...ok, endpoints: { "unused.invalid": { limits: { maxQueries: 0 } } } },
    { ...ok, endpoints: { "https://invalid/": { order: ["not-a-method"] } } },
  ]) {
    assert.throws(() => discoveryPlan(value), /G-D1/);
    assert.throws(() => projectedDiscovery(value), /G-D1/);
  }
});
