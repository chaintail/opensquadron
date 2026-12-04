/**
 * Canonical JSON, byte for byte the form `@opensquadron/contracts/agentic` defines in `canonicalJson`.
 *
 * `policy` takes only types from `contracts` (no workspace runtime dependency), so the function is carried
 * here; `test/parity.test.ts` checks it gives the same bytes as the contracts function on every recorded example.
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
