/**
 * Compiles the tool contract (`mcp/opensquadron-tools.json`) into MCP tool definitions: name, title,
 * description, self-contained input and output JSON Schemas, annotations and `_meta`. The MCP host runs
 * this at start-up and registers exactly what it returns.
 *
 * The compiler refuses a contract that
 * - is not the 13 tools of `TOOL_NAMES` in order, or names schemas other than `TOOL_SCHEMAS`;
 * - names a card, scope or schema that does not exist, or a card whose data schema differs from the output;
 * - would compile to a schema with a JSON `number` (decimals are strings; counts are bounded integers);
 * - would compile to an object that accepts properties it does not declare, or to an untyped `{}`.
 */
import rawContract from "../../mcp/opensquadron-tools.json" with { type: "json" };
import { CARD_TEMPLATES } from "./cards.ts";
import { TOOL_NAMES, TOOL_SCHEMAS, ToolContractSchema } from "./contract.ts";
import type { ToolContract, ToolName } from "./contract.ts";
import { allJsonSchemas, closure } from "./jsonschema.ts";
import type { JsonObject } from "./jsonschema.ts";

export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
export interface CompiledTool {
  name: ToolName;
  title: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema: JsonObject;
  /** Schema of the result's `_meta`, for draft tools. Not sent to clients; the host validates against it. */
  resultMetaSchema?: JsonObject;
  annotations: McpToolAnnotations;
  _meta: JsonObject;
}

const PREFIX = "#/$defs/";

/** The tool contract as committed. */
export const TOOL_CONTRACT: ToolContract = ToolContractSchema.parse(rawContract) as ToolContract;

/** A self-contained schema for `name`: its body at the root and every name it reaches under `$defs`. */
export function selfContained(name: string, defs: Record<string, JsonObject>): JsonObject {
  const root = defs[name];
  if (!root) throw new Error(`unknown schema name ${name}`);
  const reached = closure([name], defs, PREFIX).filter((n) => n !== name);
  if (reached.length === 0) return { ...root };
  const $defs: JsonObject = {};
  for (const n of reached) $defs[n] = defs[n];
  return { ...root, $defs };
}

/** Problems that break "decimal strings only, no extra properties"; empty when the schema is clean. */
export function schemaProblems(schema: unknown, path = "#"): string[] {
  const out: string[] = [];
  const MAPS = ["properties", "$defs", "patternProperties", "dependentSchemas"];
  const ONE = ["items", "additionalProperties", "propertyNames", "not", "contains", "if", "then", "else", "unevaluatedProperties"];
  const MANY = ["prefixItems", "anyOf", "oneOf", "allOf"];
  const walk = (v: unknown, at: string): void => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return;
    const o = v as JsonObject;
    if (Object.keys(o).every((k) => k === "description" || k === "title")) out.push(`${at}: untyped schema`);
    const types = Array.isArray(o.type) ? o.type : [o.type];
    if (types.includes("number")) out.push(`${at}: JSON number (use an exact decimal string or a bounded integer)`);
    if (types.includes("object")) {
      if (o.properties !== undefined) {
        if (o.additionalProperties !== false) out.push(`${at}: object accepts undeclared properties`);
      } else if (!o.additionalProperties || typeof o.additionalProperties !== "object") {
        out.push(`${at}: object without declared properties or a typed map`);
      }
    }
    for (const [k, x] of Object.entries(o)) {
      if (MAPS.includes(k) && x && typeof x === "object") for (const [n, sub] of Object.entries(x)) walk(sub, `${at}/${k}/${n}`);
      else if (ONE.includes(k)) walk(x, `${at}/${k}`);
      else if (MANY.includes(k) && Array.isArray(x)) x.forEach((sub, i) => walk(sub, `${at}/${k}/${i}`));
    }
  };
  walk(schema, path);
  return out;
}

/** Compiles a tool contract; throws with every problem found. */
export function compileToolContract(input: unknown = rawContract): CompiledTool[] {
  const contract = ToolContractSchema.parse(input) as ToolContract;
  const defs = allJsonSchemas((n) => `${PREFIX}${n}`);
  const problems: string[] = [];

  const names = contract.tools.map((t) => t.name);
  if (names.join(",") !== TOOL_NAMES.join(",")) problems.push(`tools must be ${TOOL_NAMES.join(", ")} in that order; found ${names.join(", ")}`);
  const scopes = new Set(contract.scopes.map((s) => s.id));
  const cards = new Map(contract.cards.map((c) => [c.id, c]));
  for (const c of contract.cards) {
    if (CARD_TEMPLATES[c.id] !== c.template) problems.push(`card ${c.id}: template must be ${CARD_TEMPLATES[c.id]}`);
    if (!defs[c.data]) problems.push(`card ${c.id}: unknown data schema ${c.data}`);
  }

  const tools: CompiledTool[] = [];
  for (const t of contract.tools) {
    const want: { input: string; output: string; resultMeta?: string } = TOOL_SCHEMAS[t.name];
    if (t.input !== want.input || t.output !== want.output || t.resultMeta !== want.resultMeta) {
      problems.push(`${t.name}: schemas must be ${JSON.stringify(want)}`);
    }
    if (!scopes.has(t.scope)) problems.push(`${t.name}: scope ${t.scope} is not declared`);
    for (const n of [t.input, t.output, ...(t.resultMeta ? [t.resultMeta] : [])]) {
      if (!defs[n]) problems.push(`${t.name}: unknown schema ${n}`);
    }
    if (t.readOnly && t.scope !== "read") problems.push(`${t.name}: a read-only tool must have read scope`);
    if (t.visibility === "private" && t.card) problems.push(`${t.name}: a private tool has no card of its own`);
    const card = t.card ? cards.get(t.card) : undefined;
    if (t.card && !card) problems.push(`${t.name}: card ${t.card} is not declared`);
    if (card && card.data !== t.output) problems.push(`${t.name}: card ${card.id} renders ${card.data}, the tool returns ${t.output}`);
    if (problems.length > 0) continue;

    const inputSchema = selfContained(t.input, defs);
    const outputSchema = selfContained(t.output, defs);
    if (inputSchema.type !== "object") problems.push(`${t.name}: input root must be an object`);
    if (outputSchema.type !== "object" && !Array.isArray(outputSchema.oneOf) && !Array.isArray(outputSchema.anyOf)) {
      problems.push(`${t.name}: output root must be an object`);
    }
    problems.push(...schemaProblems(inputSchema, `${t.name}.input`), ...schemaProblems(outputSchema, `${t.name}.output`));

    const _meta: JsonObject = {
      "openai/visibility": t.visibility,
      "openai/toolInvocation/invoking": t.invoking,
      "openai/toolInvocation/invoked": t.invoked,
      securitySchemes: [{ type: "oauth2", scopes: [t.scope] }],
    };
    if (card) _meta["openai/outputTemplate"] = card.template;
    if (t.visibility === "private") _meta["openai/widgetAccessible"] = true;
    tools.push({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema,
      outputSchema,
      ...(t.resultMeta ? { resultMetaSchema: selfContained(t.resultMeta, defs) } : {}),
      annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: t.idempotent, openWorldHint: false },
      _meta,
    });
  }
  if (problems.length > 0) throw new Error(`tool contract refused:\n- ${problems.join("\n- ")}`);
  return tools;
}

/** Tools a model may see: every tool but the private ones. */
export function modelVisibleTools(tools: readonly CompiledTool[]): CompiledTool[] {
  return tools.filter((t) => t._meta["openai/visibility"] !== "private");
}
