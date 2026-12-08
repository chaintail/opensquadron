/**
 * Reads transaction signatures out of the proof files. A proof file is any JSON document; a
 * signature is a record anywhere in it that carries a 64-byte base58 value under `signature`,
 * `sig` or a name ending in `Sig` or `Signature`, annotated the way `npm run verify` expects
 * (`programId`, `signer`, `expectedError`). Nothing is invented: a file with no such record lists
 * nothing.
 */

export interface ProofSignature {
  /** The transaction signature, base58. */
  signature: string;
  programId?: string;
  signer?: string;
  /** Null for a transaction that succeeded; the recorded error for one that was expected to fail. */
  expectedError: unknown;
  expectedErrorName?: string;
  /** What the signature is for, in words: "Create hedge proposal", "Approve 2". */
  label: string;
  /** The venue the record names, when it names one. */
  venue?: string;
  file: string;
  /** JSON pointer to the record, so a reader can find it in the file. */
  pointer: string;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG_KEY = /^(?:sig|signature)$/i;
const SIG_SUFFIX = /(?:Sig|Signature|_sig|_signature)$/;
const DESCRIBES = ["label", "step", "title", "name", "action", "event", "kind"] as const;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Decoded byte length of a base58 string, without a library: leading ones are zero bytes. */
export function base58Length(text: string): number {
  if (!BASE58.test(text)) return -1;
  const bytes: number[] = [];
  for (const ch of text) {
    let carry = ALPHABET.indexOf(ch);
    for (let i = 0; i < bytes.length; i++) {
      carry += (bytes[i] as number) * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  return bytes.length + zeros;
}

export function isSignature(value: unknown): boolean {
  return typeof value === "string" && value.length >= 80 && value.length <= 90 && base58Length(value) === 64;
}

function signatureText(value: unknown): value is string {
  return isSignature(value);
}

function isAddressLike(value: unknown): value is string {
  return typeof value === "string" && value.length >= 32 && value.length <= 44 && base58Length(value) === 32;
}

/** "createSig" becomes "Create", "fillSignature" "Fill", "approve_sig" "Approve". */
export function humanize(name: string): string {
  const stem = name.replace(SIG_SUFFIX, "");
  const spaced = stem
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  if (spaced === "") return "";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function singular(word: string): string {
  return word.replace(/ies$/, "y").replace(/s$/, "");
}

interface Step {
  key: string;
  index?: number;
}

function labelFor(record: Record<string, unknown>, key: string, trail: Step[]): string {
  for (const field of DESCRIBES) {
    const v = record[field];
    if (typeof v === "string" && v.trim() !== "" && !isSignature(v)) return v.trim();
  }
  if (!SIG_KEY.test(key)) {
    const named = humanize(key);
    if (named !== "") return named;
  }
  // A bare `signature` is named by the nearest property above it, singular inside a list.
  for (let i = trail.length - 1; i >= 0; i--) {
    const step = trail[i] as Step;
    if (step.index !== undefined) continue;
    const named = humanize(step.key);
    if (named === "") continue;
    const inList = (trail[trail.length - 1] as Step | undefined)?.index !== undefined;
    return inList ? singular(named) : named;
  }
  return "Transaction";
}

/** Labels that repeat are numbered in file order: "Approve 1", "Approve 2". */
function numberRepeats(list: ProofSignature[]): void {
  const counts = new Map<string, number>();
  for (const s of list) counts.set(s.label, (counts.get(s.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const s of list) {
    if ((counts.get(s.label) ?? 0) < 2) continue;
    const n = (seen.get(s.label) ?? 0) + 1;
    seen.set(s.label, n);
    s.label = `${s.label} ${n}`;
  }
}

function venueOf(trail: readonly Record<string, unknown>[]): string | undefined {
  for (let i = trail.length - 1; i >= 0; i--) {
    const v = (trail[i] as Record<string, unknown>).venue;
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

/** Every signature record in a document, in the order the file holds them. */
export function extractSignatures(doc: unknown, file: string): ProofSignature[] {
  const out: ProofSignature[] = [];
  const seen = new Set<string>();

  function visit(value: unknown, pointer: string, steps: Step[], records: Record<string, unknown>[]): void {
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${pointer}/${i}`, [...steps, { key: (steps[steps.length - 1] as Step | undefined)?.key ?? "", index: i }], records));
      return;
    }
    if (!isObject(value)) return;
    const here = [...records, value];
    for (const [key, child] of Object.entries(value)) {
      const at = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      if ((SIG_KEY.test(key) || SIG_SUFFIX.test(key)) && signatureText(child)) {
        const id = `${at}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const venue = venueOf(here);
        out.push({
          signature: child,
          ...(isAddressLike(value.programId) ? { programId: value.programId } : {}),
          ...(isAddressLike(value.signer) ? { signer: value.signer } : {}),
          expectedError: Object.hasOwn(value, "expectedError") ? value.expectedError : null,
          ...(typeof value.expectedErrorName === "string" ? { expectedErrorName: value.expectedErrorName } : {}),
          label: labelFor(value, key, steps),
          ...(venue === undefined ? {} : { venue }),
          file,
          pointer: at,
        });
        continue;
      }
      visit(child, at, [...steps, { key }], here);
    }
  }

  visit(doc, "", [], []);
  numberRepeats(out);
  return out;
}

export interface ProofFile {
  /** The file name without its extension. */
  stem: string;
  signatures: ProofSignature[];
  /** The multisig the file records under `squadron.multisig` (or `squadron`), when it names one. */
  squadron?: string;
}

/**
 * `proof/cut1/signatures.json` records the rehearsal squadron; every other file in that folder
 * records the live squadron. The live one is listed first.
 */
const REHEARSAL = "signatures";

export function groupTitle(stem: string): string {
  return stem === REHEARSAL ? "Rehearsal squadron" : "Live squadron";
}

export function stemOf(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.json$/i, "");
}

/** Parsed documents by path to the files that hold signatures, live squadron first. */
export function readProofFiles(documents: Record<string, unknown>): ProofFile[] {
  const files = Object.entries(documents).map(([path, doc]) => {
    const stem = stemOf(path);
    const named = isObject(doc) ? doc.squadron : undefined;
    const multisig = isObject(named) ? named.multisig : named;
    return { stem, signatures: extractSignatures(doc, path), ...(isAddressLike(multisig) ? { squadron: multisig } : {}) };
  });
  return files
    .filter((f) => f.signatures.length > 0)
    .sort((a, b) => Number(a.stem === REHEARSAL) - Number(b.stem === REHEARSAL) || a.stem.localeCompare(b.stem));
}

/** The first squadron the proof files record: the one a visitor can open without a wallet. */
export function proofSquadron(files: readonly ProofFile[]): string | undefined {
  return files.find((f) => f.squadron !== undefined)?.squadron;
}

export type Loaders = Record<string, () => Promise<unknown>>;

/** Runs every loader and reads the documents. One file that fails to load fails the read. */
export async function loadFrom(loaders: Loaders): Promise<ProofFile[]> {
  const entries = await Promise.all(Object.entries(loaders).map(async ([path, load]) => [path, await load()] as const));
  return readProofFiles(Object.fromEntries(entries));
}
