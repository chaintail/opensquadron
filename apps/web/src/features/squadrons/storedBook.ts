/** Shared by the application shell and roster. Reading a saved alias needs
 * only the network and base58 addresses, never the proposal parsing schemas. */
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";

export interface PendingCreated {
  signature: string;
  createdAt: number;
}

export const PENDING_TTL_MS = 10 * 60_000;

export const SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

export interface Book {
  version: 1;
  /** Older devices could pin their initial roster. Their explicit visibility choices still apply. */
  seeded: boolean;
  added: string[];
  archived: string[];
  names: Record<string, string>;
  /** The squadron opened last. */
  current: string | null;
  /** Newly created squadrons waiting for both RPC endpoints to serve them. */
  pending?: Record<string, PendingCreated>;
}

/** Earlier books carried no network information. Only the explicit review
 * in Squadrons can read them. Ordinary screens always use the selected network. */
export const LEGACY_BOOK_KEY = "opensquadron.squadrons.v1";
export const bookKey = (network: Network) => `${LEGACY_BOOK_KEY}.${network}`;
/** Mainnet fixture key for the web rehearsal and list-check driver. */
export const BOOK_KEY = bookKey("mainnet-beta");

export function emptyBook(): Book {
  return { version: 1, seeded: false, added: [], archived: [], names: {}, current: null };
}

export function parseBook(raw: string | null): Book {
  if (raw === null) return emptyBook();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return emptyBook();
  }
  if (typeof data !== "object" || data === null) return emptyBook();
  const d = data as Record<string, unknown>;
  const list = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && isAddress(x)))] : []);
  const names: Record<string, string> = {};
  if (typeof d.names === "object" && d.names !== null) {
    for (const [k, v] of Object.entries(d.names)) if (isAddress(k) && typeof v === "string" && v.trim() !== "") names[k] = v.trim().slice(0, 40);
  }
  const pending: Record<string, PendingCreated> = {};
  if (typeof d.pending === "object" && d.pending !== null) {
    for (const [k, v] of Object.entries(d.pending)) {
      if (!isAddress(k) || typeof v !== "object" || v === null) continue;
      const entry = v as Record<string, unknown>;
      if (typeof entry.signature === "string" && SIG_PATTERN.test(entry.signature) && typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) && entry.createdAt >= 0) {
        pending[k] = { signature: entry.signature, createdAt: entry.createdAt };
      }
    }
  }
  return {
    version: 1,
    seeded: d.seeded === true,
    added: list(d.added),
    archived: list(d.archived),
    names,
    current: typeof d.current === "string" && isAddress(d.current) ? d.current : null,
    ...(Object.keys(pending).length > 0 ? { pending } : {}),
  };
}

export function serializeBook(b: Book): string {
  return JSON.stringify(b);
}
