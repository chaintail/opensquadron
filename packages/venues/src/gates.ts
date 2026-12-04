import type { VenueId } from '@opensquadron/contracts';

/** Paths are relative to the repository root, or the root of a published proof bundle. */
export const VENUE_GATES = Object.freeze({
  jupiter: Object.freeze({ gate: 'G-J1', path: 'proof/gates/j1.json' }),
  percolator: Object.freeze({ gate: 'G-P1', path: 'proof/gates/p1.json' }),
  phoenix: Object.freeze({ gate: 'G-X1b', path: 'proof/gates/x1b.json' }),
} satisfies Record<VenueId, { gate: string; path: string }>);

/** Read the current file contents; null means missing. A reader may also reject on I/O errors. */
export type ReadGateFile = (path: string) => Promise<string | null>;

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
  if (typeof record.status === 'string') record.status = record.status.toLowerCase();
  if (record.gate !== gate) return [`${prefix}: gate identity does not match`];
  if (!['pass', 'fail', 'skipped'].includes(record.status as string)) {
    return [`${prefix}: expected status pass, fail or skipped`];
  }
  if (record.reason !== undefined && (typeof record.reason !== 'string' || !record.reason.trim())) {
    return [`${prefix}: gate reason must be a nonempty string`];
  }
  // Local simulations cannot satisfy the live gates even if a file is mislabelled.
  if (record.kind === 'simulation') return [`${prefix}: simulation evidence cannot enable trading`];
  if (record.status === 'pass') return [];
  return [`${prefix}: ${record.status}${record.reason ? ` — ${record.reason}` : ''}`];
}
