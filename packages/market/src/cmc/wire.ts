/** Preserve numeric JSON lexemes before parsing, including values above binary64 precision. */
export function parseWire(text: string): unknown {
  return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (token: string, offset: number) => {
      if (token.startsWith('"')) return token;
      if (text.slice(offset + token.length).trimStart().startsWith(":")) throw new Error("Invalid JSON key");
      return JSON.stringify(token);
    })) as unknown;
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid CMC object");
  return value as Record<string, unknown>;
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid CMC array");
  return value;
}
export function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Invalid CMC string");
  return value;
}
export function id(value: unknown): string {
  const result = text(value);
  if (!/^[1-9]\d*$/.test(result)) throw new Error("Invalid CMC ID");
  return result;
}
/** Expand decimal notation with string operations, without arithmetic or rounding. */
export function decimal(value: unknown): string {
  const raw = text(value);
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match || raw.length > 4096) throw new Error("Invalid CMC decimal");
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) throw new Error("Invalid CMC exponent");
  const whole = match[1]!;
  const digits = whole + (match[2] ?? "");
  const point = whole.length + exponent;
  const expanded = point <= 0 ? "0." + "0".repeat(-point) + digits
    : point >= digits.length ? digits + "0".repeat(point - digits.length)
    : digits.slice(0, point) + "." + digits.slice(point);
  return expanded.replace(/^0+(?=\d)/, "");
}
export function time(value: unknown): number {
  const raw = text(value);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(raw)) throw new Error("Invalid CMC time");
  const result = Date.parse(raw);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error("Invalid CMC time");
  return result;
}
export function mint(value: unknown): string {
  const result = text(value);
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(result)) throw new Error("Invalid Solana mint");
  return result;
}
