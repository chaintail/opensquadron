/**
 * The squadrons this device lists: names given here, the archive, and the squadrons added by
 * address, QR code, link or discovery. Pure; storage is passed in. Tested under `node --test`.
 *
 * The device keeps explicit choices and addresses awaiting creation confirmation. Live
 * discovery results belong to the active key and are never written as a batch.
 */
import { U64Schema } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";

export interface PendingCreated {
  signature: string;
  createdAt: number;
}

export const PENDING_TTL_MS = 10 * 60_000;

const SIG_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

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

export const BOOK_KEY = "opensquadron.squadrons.v1";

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

const without = (list: readonly string[], key: string) => list.filter((k) => k !== key);

/** Adding does not fix the roster: squadrons later found for the key still join it (see `seedBook`). */
export function addSquadron(b: Book, multisig: string): Book {
  return { ...b, added: b.added.includes(multisig) ? b.added : [...b.added, multisig], archived: without(b.archived, multisig) };
}

/** Records a newly created squadron with its landing signature until both endpoints serve it. */
export function markPendingSquadron(b: Book, multisig: string, signature: string, now = Date.now()): Book {
  const base = addSquadron(b, multisig);
  if (!SIG_PATTERN.test(signature)) return base;
  return {
    ...base,
    pending: {
      ...(base.pending ?? {}),
      [multisig]: { signature, createdAt: now },
    },
  };
}

/** Clears the pending-confirmation marker once both endpoints serve the squadron. */
export function confirmPendingSquadron(b: Book, multisig: string): Book {
  if (!b.pending || !(multisig in b.pending)) return b;
  const next = { ...b.pending };
  delete next[multisig];
  const rest = { ...b };
  if (Object.keys(next).length > 0) rest.pending = next;
  else delete rest.pending;
  return rest;
}

/** Returns the pending creation entry while within `PENDING_TTL_MS`, else null. */
export function pendingSquadronOf(b: Book, multisig: string, now = Date.now()): PendingCreated | null {
  const entry = b.pending?.[multisig];
  if (!entry) return null;
  if (now - entry.createdAt > PENDING_TTL_MS) return null;
  return entry;
}

export function archiveSquadron(b: Book, multisig: string): Book {
  return b.archived.includes(multisig) ? b : { ...b, archived: [...b.archived, multisig] };
}

export function restoreSquadron(b: Book, multisig: string): Book {
  return { ...b, archived: without(b.archived, multisig) };
}

/** An empty name clears the name. */
export function renameSquadron(b: Book, multisig: string, name: string): Book {
  const names = { ...b.names };
  const clean = name.trim().slice(0, 40);
  if (clean === "") delete names[multisig];
  else names[multisig] = clean;
  return { ...b, names };
}

export function openSquadron(b: Book, multisig: string): Book {
  return b.current === multisig ? b : { ...b, current: multisig };
}

/**
 * True once a list that found something has been taken into the roster. A book an earlier build
 * marked from an empty list, with nothing in it, is not fixed yet.
 */
function fixed(b: Book): boolean {
  return b.seeded && (b.added.length > 0 || b.archived.length > 0);
}

/**
 * The first list that finds something joins the roster, merged with what this device added; later
 * lists only feed "Find with my key". An empty list (no key yet, or none found) fixes nothing.
 */
export function seedBook(b: Book, listed: readonly string[]): Book {
  if (fixed(b) || listed.length === 0) return b;
  return { ...b, seeded: true, added: [...new Set([...b.added, ...listed])] };
}

/** Squadrons on the roster, in the order they were added; archived ones are kept apart. */
export function roster(b: Book, listed: readonly string[]): { active: string[]; archived: string[] } {
  const all = fixed(b) ? b.added : [...new Set([...b.added, ...listed])];
  return { active: all.filter((k) => !b.archived.includes(k)), archived: all.filter((k) => b.archived.includes(k)) };
}

const LINK_PATH = /^\/s\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/(?:p|proposals)\/[0-9]+)?\/?$/;

export type Parsed = { ok: true; multisig: string; proposal?: string } | { ok: false };

const PUBLIC_PROPOSAL = /^https:\/\/app\.opensquadron\.com\/s\/([1-9A-HJ-NP-Za-km-z]{32,44})\/(?:proposals|p)\/([1-9][0-9]{0,19})\/?$/;
export function proposalPath(multisig: string, index: string) {
  return "/s/" + multisig + "/proposals/" + index;
}

/** An address, an https link `/s/<multisig>` (with or without `/proposals/<index>` or `/p/<index>`), or `opensquadron://s/<multisig>`. */
export function parseSquadronInput(text: string): Parsed {
  const t = text.trim();
  if (isAddress(t)) return { ok: true, multisig: t };
  // Only an exact, public review route can carry an index. No fragments, query, action or redirect.
  // A self-hosted /p/ link still imports an address as it did in previous versions.
  const proposal = PUBLIC_PROPOSAL.exec(t);
  if (proposal) {
    const [, key, index] = proposal;
    return key && index && isAddress(key) && U64Schema.safeParse(index).success
      ? { ok: true, multisig: key, proposal: index } : { ok: false };
  }
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    return { ok: false };
  }
  if (url.username || url.password || url.pathname.includes("/proposals/") ||
      (url.hostname === "app.opensquadron.com" && url.pathname.includes("/p/"))) return { ok: false };
  if (url.protocol === "https:" || url.protocol === "http:") {
    const m = LINK_PATH.exec(url.pathname);
    if (m?.[1] && isAddress(m[1])) return { ok: true, multisig: m[1] };
  }
  if (url.protocol === "opensquadron:") {
    const m = LINK_PATH.exec(`/${url.hostname}${url.pathname}`);
    if (m?.[1] && isAddress(m[1])) return { ok: true, multisig: m[1] };
  }
  return { ok: false };
}

/** The link the QR code carries. */
export function squadronLink(origin: string, multisig: string): string {
  return `${origin}/s/${multisig}`;
}
