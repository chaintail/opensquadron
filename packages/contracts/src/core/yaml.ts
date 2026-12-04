/**
 * A small deterministic YAML 1.2 writer for JSON-shaped values (objects, arrays, strings, numbers,
 * booleans, null). Strings that could read as anything but a plain string are double-quoted with JSON
 * escaping, which YAML 1.2 accepts. Key order is the insertion order of the input.
 */

const PLAIN = /^[A-Za-z_/$#][A-Za-z0-9_./${}#-]*$/;
const RESERVED = new Set(["true", "false", "null", "yes", "no", "on", "off", "y", "n", "~"]);

function scalar(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`yaml: non-finite number ${v}`);
    return String(v);
  }
  if (typeof v === "string") {
    if (PLAIN.test(v) && !RESERVED.has(v.toLowerCase()) && !v.startsWith("#")) return v;
    return JSON.stringify(v);
  }
  throw new Error(`yaml: unsupported value ${typeof v}`);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isEmpty(v: unknown): boolean {
  return (Array.isArray(v) && v.length === 0) || (isObject(v) && Object.keys(v).length === 0);
}

function inline(v: unknown): string {
  if (Array.isArray(v)) return "[]";
  if (isObject(v)) return "{}";
  return scalar(v);
}

function emit(v: unknown, indent: string, out: string[]): void {
  if (isObject(v)) {
    for (const [k, child] of Object.entries(v)) {
      if (child === undefined) continue;
      const key = scalar(k);
      if ((isObject(child) || Array.isArray(child)) && !isEmpty(child)) {
        out.push(`${indent}${key}:`);
        emit(child, `${indent}  `, out);
      } else {
        out.push(`${indent}${key}: ${inline(child)}`);
      }
    }
    return;
  }
  if (Array.isArray(v)) {
    for (const item of v) {
      if ((isObject(item) || Array.isArray(item)) && !isEmpty(item)) {
        const sub: string[] = [];
        emit(item, `${indent}  `, sub);
        const first = sub[0] ?? "";
        sub[0] = `${indent}- ${first.slice(indent.length + 2)}`;
        out.push(...sub);
      } else {
        out.push(`${indent}- ${inline(item)}`);
      }
    }
    return;
  }
  out.push(`${indent}${scalar(v)}`);
}

export function toYaml(v: unknown): string {
  const out: string[] = [];
  emit(v, "", out);
  return `${out.join("\n")}\n`;
}
