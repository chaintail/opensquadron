import { createHash } from 'node:crypto';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * Deterministic UTF-8 RFC-8259 canonical JSON encoder shared with DifferentialDecodeTest.kt.
 * Object keys sort lexicographically by UTF-16 code unit; strings escape control bytes with
 * lowercase 4-digit hex; integers carry no exponent or trailing decimal point.
 */
function escapeString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += value[i];
  }
  return `${out}"`;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`Non-integer number in canonical JSON: ${value}`);
    return String(value);
  }
  if (typeof value === 'string') return escapeString(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(k => record[k] !== undefined).sort();
    return `{${keys.map(k => `${escapeString(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  throw new Error(`Unsupported canonical JSON type: ${typeof value}`);
}

export function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

export interface JsonDifference {
  path: string;
  expected: string;
  actual: string;
}

/** Reports every structural or scalar difference between two JSON values. */
export function diffJson(expected: unknown, actual: unknown, path = '$'): JsonDifference[] {
  if (expected === actual) return [];
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    return [{ path, expected: canonicalJson(expected), actual: canonicalJson(actual) }];
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return [{ path, expected: canonicalJson(expected), actual: canonicalJson(actual) }];
    }
    const diffs: JsonDifference[] = [];
    const max = Math.max(expected.length, actual.length);
    for (let i = 0; i < max; i++) {
      if (i >= expected.length) diffs.push({ path: `${path}[${i}]`, expected: '<missing>', actual: canonicalJson(actual[i]) });
      else if (i >= actual.length) diffs.push({ path: `${path}[${i}]`, expected: canonicalJson(expected[i]), actual: '<missing>' });
      else diffs.push(...diffJson(expected[i], actual[i], `${path}[${i}]`));
    }
    return diffs;
  }
  const expObj = expected as Record<string, unknown>;
  const actObj = actual as Record<string, unknown>;
  const keys = [...new Set([
    ...Object.keys(expObj).filter(k => expObj[k] !== undefined),
    ...Object.keys(actObj).filter(k => actObj[k] !== undefined),
  ])].sort();
  const diffs: JsonDifference[] = [];
  for (const key of keys) {
    const childPath = `${path}.${key}`;
    if (expObj[key] === undefined) diffs.push({ path: childPath, expected: '<missing>', actual: canonicalJson(actObj[key]) });
    else if (actObj[key] === undefined) diffs.push({ path: childPath, expected: canonicalJson(expObj[key]), actual: '<missing>' });
    else diffs.push(...diffJson(expObj[key], actObj[key], childPath));
  }
  return diffs;
}
