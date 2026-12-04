/** Parse numerical JSON lexemes as strings before JSON.parse can round monetary values. */
export function parseWireJson(text: string): unknown {
  const quoted = text.replace(/"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (token: string, offset: number) => {
      if (token.startsWith('"')) return token;
      // Quoting a number must not turn an invalid unquoted property name into valid JSON.
      if (text.slice(offset + token.length).trimStart().startsWith(":")) throw new SyntaxError("Invalid JSON key");
      return JSON.stringify(token);
    });
  return JSON.parse(quoted) as unknown;
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid CoinGecko object");
  return value as Record<string, unknown>;
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid CoinGecko array");
  return value;
}

/** Decimal notation conversion only; no financial arithmetic or rounding. */
export function decimal(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid CoinGecko decimal");
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) throw new Error("Invalid CoinGecko decimal");
  const whole = match[1]!;
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000 || value.length > 4096) throw new Error("CoinGecko decimal out of bounds");
  const digits = whole + fraction;
  const point = whole.length + exponent;
  const expanded = point <= 0 ? "0." + "0".repeat(-point) + digits
    : point >= digits.length ? digits + "0".repeat(point - digits.length)
    : digits.slice(0, point) + "." + digits.slice(point);
  return expanded.replace(/^0+(?=\d)/, "");
}

export function timestamp(value: unknown, multiplier = 1): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error("Invalid CoinGecko timestamp");
  const result = Number(value) * multiplier;
  if (!Number.isSafeInteger(result) || result < 0) throw new Error("Invalid CoinGecko timestamp");
  return result;
}
