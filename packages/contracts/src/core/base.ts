/**
 * Primitives shared by every contract: addresses, exact decimals, readings, instructions, verified reads.
 * PLAN section 4.2, "core (contracts-v1)".
 */
import { z } from "zod";

// ---- types ----

export type Address = string; // base58
export type Sig = string; // base58
export type Exact = string; // decimal string, never a float
export type U64 = string; // decimal integer string (raw token amounts, lamports, indexes)
export type UnixMs = number;
/** `coingecko` names the source of runs, findings and briefings recorded before 2026-12-24. Nothing reads from it now. */
export type Source = "chain" | "coingecko" | "cmc" | "pyth" | "jupiter" | "dexscreener" | "percolator" | "phoenix";
/** Declared with the venues in section 4.2; kept here so decode and venue contracts share it without a cycle. */
export type VenueId = "jupiter" | "percolator" | "phoenix";
export interface Reading<T> {
  value: T;
  source: Source;
  observedAt: UnixMs;
  sourceAt?: UnixMs;
  slot?: number;
  stale: boolean;
  endpoint?: string;
}
export interface Ix {
  programId: Address;
  keys: { pubkey: Address; isSigner: boolean; isWritable: boolean }[];
  dataB64: string;
}
/**
 * v1.3. Lowercase hex SHA-256 of an account's existence tag followed by its data: SHA-256(0x01 || data) for an
 * account that exists, SHA-256(0x00) for one that does not. `verifiedReadPreimage` builds the hashed bytes and
 * `verifiedDataHash` computes the hash, so every reader compares the same value `packages/solana` records.
 */
export type VerifiedDataHash = string;
export interface VerifiedRead {
  accounts: { address: Address; dataHash: VerifiedDataHash; slot: number }[];
  endpoints: [string, string];
  match: boolean;
}

// ---- runtime constants ----

export const SOURCES = ["chain", "coingecko", "cmc", "pyth", "jupiter", "dexscreener", "percolator", "phoenix"] as const satisfies readonly Source[];
export const VENUE_IDS = ["jupiter", "percolator", "phoenix"] as const satisfies readonly VenueId[];

/** Base58 alphabet, 32-byte public keys encode to 32 to 44 characters. */
export const ADDRESS_PATTERN = "^[1-9A-HJ-NP-Za-km-z]{32,44}$";
/** Base58, 64-byte signatures encode to 64 to 88 characters. */
export const SIG_PATTERN = "^[1-9A-HJ-NP-Za-km-z]{64,88}$";
/** Signed decimal with an optional fraction; no exponent, no leading zeros, no plus sign. */
export const EXACT_PATTERN = "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$";
/** Unsigned decimal integer of at most 20 digits (the u64 range is checked at parse time). */
export const U64_PATTERN = "^(0|[1-9][0-9]{0,19})$";
export const U64_MAX = 18446744073709551615n;
const U64_REGEX = new RegExp(U64_PATTERN);
export const HEX_PATTERN = "^([0-9a-f]{2})*$";
export const SHA256_HEX_PATTERN = "^[0-9a-f]{64}$";
/** v1.3. First byte of the bytes a `VerifiedDataHash` covers: the account does not exist. */
export const VERIFIED_READ_TAG_ABSENT = 0;
/** v1.3. First byte of the bytes a `VerifiedDataHash` covers: the account exists and its data follows. */
export const VERIFIED_READ_TAG_PRESENT = 1;

// ---- schemas ----

export const AddressSchema = z.string().regex(new RegExp(ADDRESS_PATTERN)).meta({ description: "Base58 public key" });
export const SigSchema = z.string().regex(new RegExp(SIG_PATTERN)).meta({ description: "Base58 transaction signature" });
export const ExactSchema = z
  .string()
  .regex(new RegExp(EXACT_PATTERN))
  .meta({ description: "Exact decimal string, never a float. Money, prices and percentages." });
export const U64Schema = z
  .string()
  .regex(new RegExp(U64_PATTERN))
  // Only a string that passed the pattern reaches BigInt, so a malformed value fails instead of throwing.
  .refine((s) => !U64_REGEX.test(s) || BigInt(s) <= U64_MAX, { message: "above u64 range" })
  .meta({ description: "Decimal integer string in the u64 range: raw token amounts, lamports, indexes" });
export const UnixMsSchema = z.int().nonnegative().meta({ description: "Milliseconds since the Unix epoch" });
export const SlotSchema = z.int().nonnegative();
export const SourceSchema = z.enum(SOURCES);
export const VenueIdSchema = z.enum(VENUE_IDS);
export const Base64Schema = z.base64();
export const HexSchema = z.string().regex(new RegExp(HEX_PATTERN)).meta({ description: "Lowercase hex bytes" });

/** Builds the schema of a `Reading<T>` for a given value schema. */
export function readingOf<T extends z.ZodType>(value: T) {
  return z.object({
    value,
    source: SourceSchema,
    observedAt: UnixMsSchema,
    sourceAt: UnixMsSchema.optional(),
    slot: SlotSchema.optional(),
    stale: z.boolean(),
    endpoint: z.string().optional(),
  });
}

export const ReadingExactSchema = readingOf(ExactSchema);
export const ReadingStringSchema = readingOf(z.string());

export const IxKeySchema = z.object({ pubkey: AddressSchema, isSigner: z.boolean(), isWritable: z.boolean() });
export const IxSchema = z.object({
  programId: AddressSchema,
  keys: z.array(IxKeySchema),
  dataB64: Base64Schema,
});

/** v1.3. How `VerifiedRead.accounts[].dataHash` is computed; also the JSON Schema description of the field. */
export const VERIFIED_DATA_HASH_DESCRIPTION =
  "SHA-256 of the existence tag and the account data, lowercase hex: SHA-256(0x01 || data) for an account that exists, SHA-256(0x00) for one that does not";
/** v1.3. The same pattern as the field in `VerifiedReadSchema`, for readers that check one hash. */
export const VerifiedDataHashSchema = z.string().regex(new RegExp(SHA256_HEX_PATTERN)).meta({ description: VERIFIED_DATA_HASH_DESCRIPTION });

export const VerifiedReadSchema = z.object({
  accounts: z.array(
    z.object({
      address: AddressSchema,
      dataHash: VerifiedDataHashSchema,
      slot: SlotSchema,
    }),
  ),
  endpoints: z.tuple([z.string(), z.string()]),
  match: z.boolean(),
});

// ---- verified-read hash (v1.3) ----

/** The bytes a `VerifiedDataHash` covers: the existence tag, then the account data when the account exists. */
export function verifiedReadPreimage(data: Uint8Array | null): Uint8Array {
  if (data === null) return Uint8Array.of(VERIFIED_READ_TAG_ABSENT);
  const out = new Uint8Array(data.length + 1);
  out[0] = VERIFIED_READ_TAG_PRESENT;
  out.set(data, 1);
  return out;
}

/** `VerifiedRead.accounts[].dataHash` of one account: `null` for an account that does not exist. Web Crypto, so it runs in browsers and Node. */
export async function verifiedDataHash(data: Uint8Array | null): Promise<VerifiedDataHash> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", verifiedReadPreimage(data) as Uint8Array<ArrayBuffer>));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}
