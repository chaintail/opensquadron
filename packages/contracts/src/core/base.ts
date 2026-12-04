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
export type Source = "chain" | "coingecko" | "cmc" | "pyth" | "jupiter" | "percolator" | "phoenix";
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
export interface VerifiedRead {
  accounts: { address: Address; dataHash: string; slot: number }[];
  endpoints: [string, string];
  match: boolean;
}

// ---- runtime constants ----

export const SOURCES = ["chain", "coingecko", "cmc", "pyth", "jupiter", "percolator", "phoenix"] as const satisfies readonly Source[];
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

export const VerifiedReadSchema = z.object({
  accounts: z.array(
    z.object({
      address: AddressSchema,
      dataHash: z.string().regex(new RegExp(SHA256_HEX_PATTERN)).meta({ description: "SHA-256 of the account data, lowercase hex" }),
      slot: SlotSchema,
    }),
  ),
  endpoints: z.tuple([z.string(), z.string()]),
  match: z.boolean(),
});
