/**
 * JSON Schema (draft 2020-12) for the agentic names, generated from the zod schemas together with the core
 * names so references across the two resolve. Also the closure helper the tool compiler and OpenAPI use.
 */
import { z } from "zod";
import { CORE_SCHEMAS } from "../core/index.ts";
import { AGENTIC_SCHEMAS, AGENTIC_SCHEMA_NAMES } from "./registry.ts";

export const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

export type JsonObject = Record<string, unknown>;

/** Core and agentic schemas by name. */
export const ALL_SCHEMAS: Record<string, z.ZodType> = { ...CORE_SCHEMAS, ...AGENTIC_SCHEMAS };

export function isAgenticName(name: string): boolean {
  return Object.hasOwn(AGENTIC_SCHEMAS, name);
}

/** JSON Schema for every core and agentic name; `ref(name)` writes a reference to another name. */
export function allJsonSchemas(ref: (name: string) => string): Record<string, JsonObject> {
  const reg = z.registry<{ id: string }>();
  for (const [name, schema] of Object.entries(ALL_SCHEMAS)) reg.add(schema, { id: name });
  const { schemas } = z.toJSONSchema(reg, { target: "draft-2020-12", uri: ref, unrepresentable: "throw" }) as {
    schemas: Record<string, JsonObject>;
  };
  const out: Record<string, JsonObject> = {};
  for (const name of Object.keys(ALL_SCHEMAS).sort()) {
    const { $schema: _s, $id: _i, ...rest } = schemas[name] ?? {};
    out[name] = rest;
  }
  return out;
}

/** Names a schema refers to, written as `<prefix><Name>`. */
export function refsOf(schema: unknown, prefix: string): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "$ref" && typeof x === "string" && x.startsWith(prefix)) out.add(x.slice(prefix.length));
        else walk(x);
      }
    }
  };
  walk(schema);
  return out;
}

/** The names `roots` reach through references, roots included, sorted. */
export function closure(roots: Iterable<string>, defs: Record<string, JsonObject>, prefix: string): string[] {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const n = stack.pop() as string;
    if (seen.has(n)) continue;
    const s = defs[n];
    if (!s) throw new Error(`unknown schema name ${n}`);
    seen.add(n);
    for (const r of refsOf(s, prefix)) if (!seen.has(r)) stack.push(r);
  }
  return [...seen].sort();
}

/**
 * One file per agentic name under `schema/agentic/`, referencing agentic siblings by file name and core
 * names as `../core/<Name>.json`, plus `agentic.schema.json` bundling the agentic names and every core name
 * they reach under `$defs`.
 */
export function agenticSchemaFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  const split = allJsonSchemas((n) => (isAgenticName(n) ? `${n}.json` : `../core/${n}.json`));
  for (const name of AGENTIC_SCHEMA_NAMES) {
    files[`${name}.json`] = json({ $schema: JSON_SCHEMA_DIALECT, $id: `${name}.json`, title: name, ...split[name] });
  }
  const local = allJsonSchemas((n) => `#/$defs/${n}`);
  const $defs: Record<string, JsonObject> = {};
  for (const n of closure(AGENTIC_SCHEMA_NAMES, local, "#/$defs/")) $defs[n] = local[n] as JsonObject;
  files["agentic.schema.json"] = json({
    $schema: JSON_SCHEMA_DIALECT,
    $id: "agentic.schema.json",
    title: "OpenSquadron agentic contracts",
    $defs,
  });
  return files;
}

export function json(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}
