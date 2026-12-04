/**
 * The squadrons this device lists: names given here, the archive, and the squadrons added by
 * address, QR code, link or discovery. Pure; storage is passed in. Tested under `node --test`.
 *
 * Nothing here is chain data. A squadron enters the book only after a read of both endpoints
 * showed it (the preview in S03); the book keeps the address and what the person typed.
 */
import { isAddress } from "../../app/address.ts";

export interface Book {
  version: 1;
  /** False until the first list arrives; the first list is taken over whole. */
  seeded: boolean;
  added: string[];
  archived: string[];
  names: Record<string, string>;
  /** The squadron opened last. */
  current: string | null;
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
  return {
    version: 1,
    seeded: d.seeded === true,
    added: list(d.added),
    archived: list(d.archived),
    names,
    current: typeof d.current === "string" && isAddress(d.current) ? d.current : null,
  };
}

export function serializeBook(b: Book): string {
  return JSON.stringify(b);
}

const without = (list: readonly string[], key: string) => list.filter((k) => k !== key);

export function addSquadron(b: Book, multisig: string): Book {
  return { ...b, seeded: true, added: b.added.includes(multisig) ? b.added : [...b.added, multisig], archived: without(b.archived, multisig) };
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

/** The first list a provider returns becomes the roster; later lists only feed discovery. */
export function seedBook(b: Book, listed: readonly string[]): Book {
  if (b.seeded) return b;
  return { ...b, seeded: true, added: [...new Set([...b.added, ...listed])] };
}

/** Squadrons on the roster, in the order they were added; archived ones are kept apart. */
export function roster(b: Book, listed: readonly string[]): { active: string[]; archived: string[] } {
  const all = b.seeded ? b.added : [...new Set([...b.added, ...listed])];
  return { active: all.filter((k) => !b.archived.includes(k)), archived: all.filter((k) => b.archived.includes(k)) };
}

const LINK_PATH = /^\/s\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:\/(?:p|proposals)\/[0-9]+)?\/?$/;

export type Parsed = { ok: true; multisig: string } | { ok: false };

/** An address, an https link `/s/<multisig>` (with or without `/proposals/<index>` or `/p/<index>`), or `opensquadron://s/<multisig>`. */
export function parseSquadronInput(text: string): Parsed {
  const t = text.trim();
  if (isAddress(t)) return { ok: true, multisig: t };
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    return { ok: false };
  }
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
