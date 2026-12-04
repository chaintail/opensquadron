/**
 * Canonical JSON: the one byte form that every hash in the agentic contracts is taken over
 * (policy hash, run inputs hash, draft hash). Web, server, Android and iOS produce the same bytes.
 *
 * - Object keys sorted by UTF-16 code unit order; keys whose value is `undefined` are left out.
 * - No whitespace. Strings use JSON escaping (`JSON.stringify`).
 * - Numbers must be safe integers; money is already an exact decimal string, so a fraction here is a bug.
 * - Arrays keep their order; an `undefined` array element is refused.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) throw new Error(`canonicalJson: ${value} is not a safe integer`);
      return String(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value
          .map((v, i) => {
            if (v === undefined) throw new Error(`canonicalJson: undefined at index ${i}`);
            return canonicalJson(v);
          })
          .join(",")}]`;
      }
      const o = value as Record<string, unknown>;
      const keys = Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson: ${typeof value} is not JSON`);
  }
}
