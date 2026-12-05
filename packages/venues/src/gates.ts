import type { VenueId } from '@opensquadron/contracts';

/** Paths are relative to the repository root, or the root of a published proof bundle. */
export const VENUE_GATES = Object.freeze({
  jupiter: Object.freeze({ gate: 'G-J1', path: 'proof/gates/j1.json' }),
  percolator: Object.freeze({ gate: 'G-P1', path: 'proof/gates/p1.json' }),
  phoenix: Object.freeze({ gate: 'G-X1b', path: 'proof/gates/x1b.json' }),
} satisfies Record<VenueId, { gate: string; path: string }>);

/** Read the current file contents; null means missing. A reader may also reject on I/O errors. */
export type ReadGateFile = (path: string) => Promise<string | null>;

const FORMAT_GATE_ID = /^opensquadron-(?:gate-)?([a-z0-9]+(?:-[a-z0-9]+)?)-v\d+$/i;

function normalizeGateId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bare = trimmed.replace(/^g-/i, '');
  return bare ? bare.toLowerCase() : null;
}

/**
 * Extracts a normalized gate identity (lowercased, without an optional `G-` prefix) from a gate
 * receipt object, preferring `gate`, then `task`, then the identifier embedded in `format`
 * (`opensquadron-gate-<id>-v<n>` or `opensquadron-<id>-v<n>`). Returns null when absent or invalid.
 */
export function extractGateIdentity(record: Record<string, unknown>): string | null {
  if (record.gate !== undefined) {
    return typeof record.gate === 'string' ? normalizeGateId(record.gate) : null;
  }
  if (record.task !== undefined) {
    return typeof record.task === 'string' ? normalizeGateId(record.task) : null;
  }
  if (record.format !== undefined) {
    if (typeof record.format !== 'string') return null;
    const match = FORMAT_GATE_ID.exec(record.format.trim());
    return match ? normalizeGateId(match[1]!) : null;
  }
  return null;
}

/** No successful result is cached: a replaced, removed or unreadable file revokes trading. */
export async function gateReasons(id: VenueId, read: ReadGateFile): Promise<string[]> {
  const { gate, path } = VENUE_GATES[id];
  const prefix = `${gate} (${path})`;
  let text: string | null;
  try {
    text = await read(path);
  } catch {
    return [`${prefix}: gate evidence could not be read`];
  }
  if (text === null) return [`${prefix}: gate evidence is missing`];

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [`${prefix}: gate evidence is invalid JSON`];
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [`${prefix}: gate evidence must be an object`];
  }
  const record = value as Record<string, unknown>;
  const expectedId = normalizeGateId(gate);
  const actualId = extractGateIdentity(record);
  if (!expectedId || actualId !== expectedId) return [`${prefix}: gate identity does not match`];
  const status = typeof record.status === 'string' ? record.status.toLowerCase() : record.status;
  if (!['pass', 'fail', 'skipped'].includes(status as string)) {
    return [`${prefix}: expected status pass, fail or skipped`];
  }
  if (record.reason !== undefined && (typeof record.reason !== 'string' || !record.reason.trim())) {
    return [`${prefix}: gate reason must be a nonempty string`];
  }
  // Local simulations cannot satisfy the live gates even if a file is mislabelled.
  if (record.kind === 'simulation') return [`${prefix}: simulation evidence cannot enable trading`];
  if (status === 'pass') return [];
  return [`${prefix}: ${status}${record.reason ? ` — ${record.reason}` : ''}`];
}
