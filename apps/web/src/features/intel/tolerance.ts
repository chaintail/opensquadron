/**
 * The squadron's price tolerance as this device holds it, in whole basis points. Storage is passed
 * in, so the rules run under `node --test`. A member's change is saved here and applied to the next
 * run of the checks; the message signature that would publish it to the squadron (S11, as a policy
 * change in S23) is not built, and the screen says "Saved on this device" until it is.
 */
import { DEFAULT_TOLERANCE, TOLERANCES } from "./model.ts";

export const TOLERANCE_KEY = "opensquadron.tolerance.v1";

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type Saved = Record<string, number>;

function read(store: KeyValueStore): Saved {
  try {
    const raw = store.getItem(TOLERANCE_KEY);
    const v: unknown = raw === null ? {} : JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Saved) : {};
  } catch {
    return {};
  }
}

export function isPreset(bps: unknown): bps is (typeof TOLERANCES)[number] {
  return typeof bps === "number" && (TOLERANCES as readonly number[]).includes(bps);
}

export function loadTolerance(store: KeyValueStore, multisig: string): number {
  const v = read(store)[multisig];
  return isPreset(v) ? v : DEFAULT_TOLERANCE;
}

export function saveTolerance(store: KeyValueStore, multisig: string, bps: number): void {
  if (!isPreset(bps)) throw new RangeError("Tolerance must be one of 25, 50, 100 or 200 basis points");
  try {
    store.setItem(TOLERANCE_KEY, JSON.stringify({ ...read(store), [multisig]: bps }));
  } catch {
    // Private mode or a full store: the choice holds for this visit only.
  }
}
