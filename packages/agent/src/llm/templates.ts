/**
 * Text templates for rule mode. The same facts always give the same text; figures are copied from the
 * facts as written and never computed here.
 */
import type { LlmWriteKind } from "@opensquadron/contracts/agentic";

const TITLES: Record<LlmWriteKind, string> = { briefing: "Briefing", audit: "Audit" };
const MAX_DEPTH = 4;

function scalar(v: unknown): string {
  if (v === null || v === undefined) return "none";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return "";
}

function isScalar(v: unknown): boolean {
  return v === null || v === undefined || ["string", "number", "boolean", "bigint"].includes(typeof v);
}

function bullets(value: unknown, indent: number, depth: number, out: string[]): void {
  const pad = "  ".repeat(indent);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isScalar(item)) out.push(`${pad}- ${scalar(item)}`);
      else if (depth >= MAX_DEPTH) out.push(`${pad}- (more detail in the record)`);
      else {
        out.push(`${pad}-`);
        bullets(item, indent + 1, depth + 1, out);
      }
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isScalar(v)) out.push(`${pad}- ${k}: ${scalar(v)}`);
      else if (depth >= MAX_DEPTH) out.push(`${pad}- ${k}: (more detail in the record)`);
      else {
        out.push(`${pad}- ${k}`);
        bullets(v, indent + 1, depth + 1, out);
      }
    }
    return;
  }
  out.push(`${pad}- ${scalar(value)}`);
}

/** Text for `LlmProvider.write` in rule mode: a title, then one headed block per top-level fact. */
export function renderTemplate(kind: LlmWriteKind, facts: unknown): string {
  const out: string[] = [TITLES[kind]];
  if (isScalar(facts)) {
    out.push("", scalar(facts));
  } else if (Array.isArray(facts)) {
    out.push("");
    bullets(facts, 0, 0, out);
  } else {
    for (const [k, v] of Object.entries(facts as Record<string, unknown>)) {
      out.push("", k);
      if (isScalar(v)) out.push(scalar(v));
      else bullets(v, 0, 1, out);
    }
  }
  return out.join("\n");
}
