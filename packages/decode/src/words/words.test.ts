import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ACTION_KINDS, PUSH_TYPES, WORDING_KEYS, WordingTableSchema, DecodedActionSchema } from "@opensquadron/contracts";
import type { DecodedAction } from "@opensquadron/contracts";
import { WORDING, WORDING_FIELDS, describe, describePush, renderWording } from "./index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const proposals = JSON.parse(readFileSync(join(here, "../../../contracts/fixtures/core/proposals.json"), "utf8")) as { actions: unknown[] }[];
const actions: DecodedAction[] = proposals.flatMap((p) => p.actions.map((a) => DecodedActionSchema.parse(a) as DecodedAction));

test("the wording table validates against the key list in contracts", () => {
  const raw = JSON.parse(readFileSync(join(here, "wording.json"), "utf8")) as unknown;
  assert.ok(WordingTableSchema.safeParse(raw).success);
  assert.deepEqual(Object.keys(WORDING).sort(), [...WORDING_KEYS].sort());
});

test("every template names only fields its kind supplies", () => {
  for (const key of WORDING_KEYS) {
    const entry = WORDING[key];
    for (const text of [entry.title, ...entry.lines]) {
      for (const m of text.matchAll(/\{([^}]*)\}/g)) {
        assert.ok(WORDING_FIELDS[key].includes(m[1] ?? ""), `${key}: unknown field ${m[0]}`);
      }
    }
  }
});

test("titles and lines are short, plain and free of jargon", () => {
  const banned = /\b(demo|mock|sample|placeholder|unverified|keeper|PDA|lamport|ATA)\b/i;
  for (const key of WORDING_KEYS) {
    const entry = WORDING[key];
    assert.ok(entry.title.length <= 60, `${key}: title too long`);
    assert.ok(!entry.title.includes("."), `${key}: title is one phrase`);
    for (const text of [entry.title, ...entry.lines]) assert.ok(!banned.test(text), `${key}: ${text}`);
  }
});

test("the fixtures cover every action kind", () => {
  assert.deepEqual([...new Set(actions.map((a) => a.kind))].sort(), [...ACTION_KINDS].sort());
});

test("recorded changes show the title and original terms without a new projection", () => {
  const terms = ["0.025000001 SOL per week (7 days) from vault 0", "Any recipient"];
  const action: DecodedAction = { kind: "config", op: "addSpendingLimit", before: "", after: terms.join("\n") };
  const historical = describe(action);
  assert.deepEqual(historical, { key: "config", title: "Add a spending limit", lines: terms });
  assert.deepEqual(renderWording("config", { opTitle: historical.title, before: "", after: action.after }), historical);
  assert.deepEqual(describe({ ...action, after: "" }).lines, []);
  const active = describe({ ...action, before: "No spending limits", after: "1 spending limit" });
  assert.deepEqual(active.lines, ["Now: No spending limits", "After: 1 spending limit"]);
});

test("each fixture action renders one title and its lines", (t) => {
  const rendered = actions.map((a) => {
    const d = describe(a);
    assert.equal(d.key, a.kind);
    assert.ok(d.title.length > 0);
    assert.ok(d.lines.length > 0);
    for (const text of [d.title, ...d.lines]) assert.ok(!/[{}]/.test(text), `unfilled field in: ${text}`);
    return d;
  });
  t.assert.snapshot(rendered);
});

test("a line with a missing field is left out and the title stays", () => {
  const d = describe({ kind: "token.authority", op: "closeAccount", account: "5whNVgEXqY3MNinRkmxxbQ7o9fbwCtjXNoiHWdTap6EC" });
  assert.equal(d.title, "Close a token account");
  assert.equal(d.lines.length, 2);
  assert.ok(!d.lines.some((l) => l.includes("Balance goes to")));
});

test("every push type renders a title, with and without an index", (t) => {
  const out = PUSH_TYPES.map((type) => ({ withIndex: describePush(type, { index: "7", market: "SOL-PERP" }), bare: describePush(type) }));
  for (const o of out) {
    assert.ok(o.withIndex.title.length > 0);
    assert.equal(o.withIndex.title, o.bare.title);
  }
  t.assert.snapshot(out);
});
