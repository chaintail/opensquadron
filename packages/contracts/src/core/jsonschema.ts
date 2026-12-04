/**
 * JSON Schema (draft 2020-12) for every named core schema, with references between names.
 */
import { z } from "zod";
import { CORE_SCHEMAS, CORE_SCHEMA_NAMES } from "./registry.ts";

export const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

type JsonObject = Record<string, unknown>;

/** JSON Schema per name; `ref(name)` decides how a reference to another name is written. */
export function coreJsonSchemas(ref: (name: string) => string): Record<string, JsonObject> {
  const reg = z.registry<{ id: string }>();
  for (const name of CORE_SCHEMA_NAMES) reg.add(CORE_SCHEMAS[name], { id: name });
  const { schemas } = z.toJSONSchema(reg, { target: "draft-2020-12", uri: ref, unrepresentable: "throw" }) as {
    schemas: Record<string, JsonObject>;
  };
  const out: Record<string, JsonObject> = {};
  for (const name of CORE_SCHEMA_NAMES) {
    const { $schema: _s, $id: _i, ...rest } = schemas[name] ?? {};
    out[name] = rest;
  }
  return out;
}

/** One file per name under `schema/core/`, referencing siblings by file name. */
export function coreSchemaFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [name, schema] of Object.entries(coreJsonSchemas((n) => `${n}.json`))) {
    files[`${name}.json`] = json({ $schema: JSON_SCHEMA_DIALECT, $id: `${name}.json`, title: name, ...schema });
  }
  files["core.schema.json"] = json({
    $schema: JSON_SCHEMA_DIALECT,
    $id: "core.schema.json",
    title: "OpenSquadron core contracts",
    $defs: coreJsonSchemas((n) => `#/$defs/${n}`),
  });
  return files;
}

export function json(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}
