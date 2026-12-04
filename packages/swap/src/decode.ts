/**
 * Jupiter Aggregator v6 exact-in swap decoder (`JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`).
 *
 * Recognizes `route`, `shared_accounts_route`, `route_v2`, and `shared_accounts_route_v2`
 * when output returns directly to the signer's associated token account and no platform or
 * positive-slippage fee is diverted. Token-ledger, exact-out, attested, fee-bearing,
 * redirected, metadata-incomplete, and tampered instructions return `null` so `DecoderRegistry`
 * preserves their raw `unknown` representation and `UNKNOWN_PROGRAM` danger flag.
 *
 * Matches Android's `opensquadron.chaincore.decode.extra.JupiterSwap` rule for rule.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address, AssetRef, Ix } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import {
  ByteCursor,
  decodeCanonicalBase64,
  isValidAddress,
  minimumOutRaw,
  rawToExact,
  shortAddress,
} from "./bytes.ts";
import { BPS_DENOMINATOR, JUPITER_AGGREGATOR_PROGRAM_ID } from "./types.ts";
import type {
  DecodedSwapDetails,
  SwapAction,
  SwapDecodeContext,
  SwapDecodeResult,
} from "./types.ts";
import { readJupiterSwapVariant } from "./variants.ts";

const TEXT_ENCODER = new TextEncoder();
const TOKEN_PROGRAMS: ReadonlySet<Address> = new Set<Address>([TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);

const ROUTE_DISC = Uint8Array.of(0xe5, 0x17, 0xcb, 0x97, 0x7a, 0xe3, 0xad, 0x2a);
const SHARED_ACCOUNTS_ROUTE_DISC = Uint8Array.of(0xc1, 0x20, 0x9b, 0x33, 0x41, 0xd6, 0x9c, 0x81);
const ROUTE_V2_DISC = Uint8Array.of(0xbb, 0x64, 0xfa, 0xcc, 0x31, 0xc4, 0xaf, 0x14);
const SHARED_ACCOUNTS_ROUTE_V2_DISC = Uint8Array.of(0xd1, 0x98, 0x53, 0x93, 0x7c, 0xfe, 0xd8, 0xe9);

const JUPITER_PROGRAM_KEY = new PublicKey(JUPITER_AGGREGATOR_PROGRAM_ID);

export const JUPITER_EVENT_AUTHORITY: Address = PublicKey.findProgramAddressSync(
  [TEXT_ENCODER.encode("__event_authority")],
  JUPITER_PROGRAM_KEY,
)[0].toBase58();

export function jupiterProgramAuthority(id: number): Address {
  if (!Number.isInteger(id) || id < 0 || id > 255) {
    throw new Error(`Invalid Jupiter authority id ${String(id)}`);
  }
  return PublicKey.findProgramAddressSync(
    [TEXT_ENCODER.encode("authority"), Uint8Array.of(id)],
    JUPITER_PROGRAM_KEY,
  )[0].toBase58();
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type IxKey = Ix["keys"][number];

const isReadonlyNonSigner = (meta: IxKey): boolean => !meta.isSigner && !meta.isWritable;
const isWritableNonSigner = (meta: IxKey): boolean => !meta.isSigner && meta.isWritable;
const isFixedReadonly = (meta: IxKey, expected: Address): boolean =>
  meta.pubkey === expected && isReadonlyNonSigner(meta);
const isAbsentSentinel = (meta: IxKey): boolean => isFixedReadonly(meta, JUPITER_AGGREGATOR_PROGRAM_ID);

function validRemainingSigners(keys: readonly IxKey[], startIndex: number, userKey: Address): boolean {
  for (let i = startIndex; i < keys.length; i++) {
    const meta = keys[i]!;
    if (meta.isSigner && meta.pubkey !== userKey) return false;
  }
  return true;
}

function validExactInParams(
  inAmount: bigint,
  slippageBps: number,
  platformFeeBps: number,
  positiveSlippageBps: number,
): boolean {
  return (
    inAmount > 0n &&
    Number.isInteger(slippageBps) &&
    slippageBps >= 0 &&
    slippageBps <= BPS_DENOMINATOR &&
    platformFeeBps === 0 &&
    positiveSlippageBps === 0
  );
}

interface RouteStep {
  readonly venues: readonly string[];
  readonly share: number;
  readonly inputIndex: number;
  readonly outputIndex: number;
}

function validateRouteSteps(steps: readonly RouteStep[], fullShare: number): string[] | null {
  if (steps.length === 0) return null;
  const shareByInput = new Map<number, number>();
  const seenOutputs = new Set<number>();
  for (const step of steps) {
    if (step.share < 1 || step.share > fullShare) return null;
    if (step.inputIndex === step.outputIndex) return null;
    if (step.inputIndex !== 0 && !seenOutputs.has(step.inputIndex)) return null;
    const total = (shareByInput.get(step.inputIndex) ?? 0) + step.share;
    if (total > fullShare) return null;
    shareByInput.set(step.inputIndex, total);
    seenOutputs.add(step.outputIndex);
  }
  if (shareByInput.get(0) !== fullShare) return null;
  for (const total of shareByInput.values()) {
    if (total !== fullShare) return null;
  }
  const uniqueVenues: string[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    for (const venue of step.venues) {
      if (!seen.has(venue)) {
        seen.add(venue);
        uniqueVenues.push(venue);
      }
    }
  }
  return uniqueVenues;
}

function readRoutePlanV1(cursor: ByteCursor): string[] | null {
  const count = cursor.count(4);
  if (count === 0) return null;
  const steps: RouteStep[] = [];
  for (let i = 0; i < count; i++) {
    const venues = readJupiterSwapVariant(cursor);
    const percent = cursor.u8();
    const inputIndex = cursor.u8();
    const outputIndex = cursor.u8();
    steps.push({ venues, share: percent, inputIndex, outputIndex });
  }
  return validateRouteSteps(steps, 100);
}

function readRoutePlanV2(cursor: ByteCursor): string[] | null {
  const count = cursor.count(5);
  if (count === 0) return null;
  const steps: RouteStep[] = [];
  for (let i = 0; i < count; i++) {
    const venues = readJupiterSwapVariant(cursor);
    const bps = cursor.u16();
    const inputIndex = cursor.u8();
    const outputIndex = cursor.u8();
    steps.push({ venues, share: bps, inputIndex, outputIndex });
  }
  return validateRouteSteps(steps, BPS_DENOMINATOR);
}

function validTokenAsset(asset: AssetRef): boolean {
  if (asset.mint === "SOL") return false;
  if (!Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 255) return false;
  return isValidAddress(asset.mint);
}

function resolveAccountOnlyAsset(tokenAccount: Address, context: SwapDecodeContext): AssetRef | null {
  const fromAccount = context.tokenAccounts?.get(tokenAccount);
  if (!fromAccount || !validTokenAsset(fromAccount)) return null;
  const fromAssets = context.assets?.get(fromAccount.mint);
  if (
    fromAssets &&
    (!validTokenAsset(fromAssets) ||
      fromAssets.mint !== fromAccount.mint ||
      fromAssets.decimals !== fromAccount.decimals)
  ) {
    return null;
  }
  return fromAssets ?? fromAccount;
}

function resolveMintAsset(mint: Address, tokenAccount: Address, context: SwapDecodeContext): AssetRef | null {
  const fromAssets = context.assets?.get(mint);
  const fromAccount = context.tokenAccounts?.get(tokenAccount);
  if (fromAssets && (!validTokenAsset(fromAssets) || fromAssets.mint !== mint)) return null;
  if (fromAccount && (!validTokenAsset(fromAccount) || fromAccount.mint !== mint)) return null;
  if (fromAssets && fromAccount && fromAssets.decimals !== fromAccount.decimals) return null;
  return fromAssets ?? fromAccount ?? null;
}

function assetLabel(asset: AssetRef): string {
  const symbol = asset.symbol?.trim();
  return symbol ? symbol : shortAddress(asset.mint);
}

function buildDecodedDetails(input: {
  variant: DecodedSwapDetails["variant"];
  user: Address;
  sourceAccount: Address;
  destAccount: Address;
  sourceTokenProgram?: Address;
  destTokenProgram: Address;
  sell: AssetRef;
  buy: AssetRef;
  inAmount: bigint;
  quotedOutAmount: bigint;
  slippageBps: number;
  venues: readonly string[];
}): DecodedSwapDetails | null {
  if (input.sell.mint === input.buy.mint) return null;
  const minBuyRaw = minimumOutRaw(input.quotedOutAmount, input.slippageBps);
  const route = `Jupiter: ${assetLabel(input.sell)} > ${assetLabel(input.buy)} via ${input.venues.join(", ")}`;
  const action: SwapAction = {
    kind: "swap",
    sell: input.sell,
    buy: input.buy,
    sellAmount: rawToExact(input.inAmount, input.sell.decimals),
    minBuyAmount: rawToExact(minBuyRaw, input.buy.decimals),
    route,
  };
  return {
    variant: input.variant,
    user: input.user,
    sourceAccount: input.sourceAccount,
    destAccount: input.destAccount,
    sourceMint: input.sell.mint,
    destMint: input.buy.mint,
    ...(input.sourceTokenProgram ? { sourceTokenProgram: input.sourceTokenProgram } : {}),
    destTokenProgram: input.destTokenProgram,
    inAmountRaw: input.inAmount.toString(),
    quotedOutAmountRaw: input.quotedOutAmount.toString(),
    minBuyAmountRaw: minBuyRaw.toString(),
    slippageBps: input.slippageBps,
    venues: [...input.venues],
    action,
  };
}

function decodeRouteV1(ix: Ix, cursor: ByteCursor, context: SwapDecodeContext): DecodedSwapDetails | null {
  if (ix.keys.length <= 9) return null;
  const venues = readRoutePlanV1(cursor);
  if (!venues) return null;
  const inAmount = cursor.u64();
  const quotedOutAmount = cursor.u64();
  const slippageBps = cursor.u16();
  const platformFeeBps = cursor.u8();
  cursor.end();
  if (!validExactInParams(inAmount, slippageBps, platformFeeBps, 0)) return null;

  const tokenProgram = ix.keys[0]!;
  const user = ix.keys[1]!;
  const sourceAccount = ix.keys[2]!;
  const destAccount = ix.keys[3]!;
  const redirectDest = ix.keys[4]!;
  const destMint = ix.keys[5]!;
  const feeAccount = ix.keys[6]!;
  const eventAuthority = ix.keys[7]!;
  const program = ix.keys[8]!;

  if (!TOKEN_PROGRAMS.has(tokenProgram.pubkey) || !isReadonlyNonSigner(tokenProgram)) return null;
  if (!user.isSigner) return null;
  if (!isWritableNonSigner(sourceAccount) || !isWritableNonSigner(destAccount)) return null;
  if (!isAbsentSentinel(redirectDest) || !isAbsentSentinel(feeAccount)) return null;
  if (!isReadonlyNonSigner(destMint)) return null;
  if (!isFixedReadonly(eventAuthority, JUPITER_EVENT_AUTHORITY) || !isFixedReadonly(program, JUPITER_AGGREGATOR_PROGRAM_ID)) {
    return null;
  }
  if (!validRemainingSigners(ix.keys, 9, user.pubkey)) return null;
  if (sourceAccount.pubkey === destAccount.pubkey) return null;

  const expectedDestAta = associatedTokenAddress(user.pubkey, destMint.pubkey, tokenProgram.pubkey);
  if (destAccount.pubkey !== expectedDestAta) return null;

  const sell = resolveAccountOnlyAsset(sourceAccount.pubkey, context);
  const buy = resolveMintAsset(destMint.pubkey, destAccount.pubkey, context);
  if (!sell || !buy) return null;

  return buildDecodedDetails({
    variant: "route",
    user: user.pubkey,
    sourceAccount: sourceAccount.pubkey,
    destAccount: destAccount.pubkey,
    destTokenProgram: tokenProgram.pubkey,
    sell,
    buy,
    inAmount,
    quotedOutAmount,
    slippageBps,
    venues,
  });
}

function decodeSharedAccountsRouteV1(
  ix: Ix,
  cursor: ByteCursor,
  context: SwapDecodeContext,
): DecodedSwapDetails | null {
  if (ix.keys.length <= 13) return null;
  const authorityId = cursor.u8();
  const venues = readRoutePlanV1(cursor);
  if (!venues) return null;
  const inAmount = cursor.u64();
  const quotedOutAmount = cursor.u64();
  const slippageBps = cursor.u16();
  const platformFeeBps = cursor.u8();
  cursor.end();
  if (!validExactInParams(inAmount, slippageBps, platformFeeBps, 0)) return null;

  const tokenProgram = ix.keys[0]!;
  const programAuth = ix.keys[1]!;
  const user = ix.keys[2]!;
  const sourceAccount = ix.keys[3]!;
  const programSourceAccount = ix.keys[4]!;
  const programDestAccount = ix.keys[5]!;
  const destAccount = ix.keys[6]!;
  const sourceMint = ix.keys[7]!;
  const destMint = ix.keys[8]!;
  const feeAccount = ix.keys[9]!;
  const token2022Program = ix.keys[10]!;
  const eventAuthority = ix.keys[11]!;
  const program = ix.keys[12]!;

  if (!TOKEN_PROGRAMS.has(tokenProgram.pubkey) || !isReadonlyNonSigner(tokenProgram)) return null;
  if (!isFixedReadonly(programAuth, jupiterProgramAuthority(authorityId))) return null;
  if (!user.isSigner) return null;
  if (
    !isWritableNonSigner(sourceAccount) ||
    !isWritableNonSigner(programSourceAccount) ||
    !isWritableNonSigner(programDestAccount) ||
    !isWritableNonSigner(destAccount)
  ) {
    return null;
  }
  if (!isReadonlyNonSigner(sourceMint) || !isReadonlyNonSigner(destMint)) return null;
  if (!isAbsentSentinel(feeAccount)) return null;
  if (!isReadonlyNonSigner(token2022Program)) return null;
  if (token2022Program.pubkey !== JUPITER_AGGREGATOR_PROGRAM_ID && token2022Program.pubkey !== TOKEN_2022_PROGRAM) {
    return null;
  }
  if (!isFixedReadonly(eventAuthority, JUPITER_EVENT_AUTHORITY) || !isFixedReadonly(program, JUPITER_AGGREGATOR_PROGRAM_ID)) {
    return null;
  }
  if (!validRemainingSigners(ix.keys, 13, user.pubkey)) return null;
  if (sourceAccount.pubkey === destAccount.pubkey) return null;

  const allowedTokenPrograms =
    token2022Program.pubkey === TOKEN_2022_PROGRAM
      ? [...new Set<Address>([tokenProgram.pubkey, TOKEN_2022_PROGRAM])]
      : [tokenProgram.pubkey];
  const sourceTokenProgram = allowedTokenPrograms.find(
    (prog) => associatedTokenAddress(programAuth.pubkey, sourceMint.pubkey, prog) === programSourceAccount.pubkey,
  );
  const destTokenProgram = allowedTokenPrograms.find(
    (prog) => associatedTokenAddress(programAuth.pubkey, destMint.pubkey, prog) === programDestAccount.pubkey,
  );
  if (!sourceTokenProgram || !destTokenProgram) return null;
  if (!TOKEN_PROGRAMS.has(sourceTokenProgram) || !TOKEN_PROGRAMS.has(destTokenProgram)) return null;

  const expectedDestAta = associatedTokenAddress(user.pubkey, destMint.pubkey, destTokenProgram);
  if (destAccount.pubkey !== expectedDestAta) return null;

  const sell = resolveMintAsset(sourceMint.pubkey, sourceAccount.pubkey, context);
  const buy = resolveMintAsset(destMint.pubkey, destAccount.pubkey, context);
  if (!sell || !buy) return null;

  return buildDecodedDetails({
    variant: "shared_accounts_route",
    user: user.pubkey,
    sourceAccount: sourceAccount.pubkey,
    destAccount: destAccount.pubkey,
    sourceTokenProgram,
    destTokenProgram,
    sell,
    buy,
    inAmount,
    quotedOutAmount,
    slippageBps,
    venues,
  });
}

function decodeRouteV2(ix: Ix, cursor: ByteCursor, context: SwapDecodeContext): DecodedSwapDetails | null {
  if (ix.keys.length <= 10) return null;
  const inAmount = cursor.u64();
  const quotedOutAmount = cursor.u64();
  const slippageBps = cursor.u16();
  const platformFeeBps = cursor.u16();
  const positiveSlippageBps = cursor.u16();
  const venues = readRoutePlanV2(cursor);
  if (!venues) return null;
  cursor.end();
  if (!validExactInParams(inAmount, slippageBps, platformFeeBps, positiveSlippageBps)) return null;

  const user = ix.keys[0]!;
  const sourceAccount = ix.keys[1]!;
  const destAccount = ix.keys[2]!;
  const sourceMint = ix.keys[3]!;
  const destMint = ix.keys[4]!;
  const sourceTokenProgram = ix.keys[5]!;
  const destTokenProgram = ix.keys[6]!;
  const redirectDest = ix.keys[7]!;
  const eventAuthority = ix.keys[8]!;
  const program = ix.keys[9]!;

  if (!user.isSigner) return null;
  if (!isWritableNonSigner(sourceAccount) || !isWritableNonSigner(destAccount)) return null;
  if (!isReadonlyNonSigner(sourceMint) || !isReadonlyNonSigner(destMint)) return null;
  if (!TOKEN_PROGRAMS.has(sourceTokenProgram.pubkey) || !isReadonlyNonSigner(sourceTokenProgram)) return null;
  if (!TOKEN_PROGRAMS.has(destTokenProgram.pubkey) || !isReadonlyNonSigner(destTokenProgram)) return null;
  if (!isAbsentSentinel(redirectDest)) return null;
  if (!isFixedReadonly(eventAuthority, JUPITER_EVENT_AUTHORITY) || !isFixedReadonly(program, JUPITER_AGGREGATOR_PROGRAM_ID)) {
    return null;
  }
  if (!validRemainingSigners(ix.keys, 10, user.pubkey)) return null;
  if (sourceAccount.pubkey === destAccount.pubkey) return null;

  const expectedDestAta = associatedTokenAddress(user.pubkey, destMint.pubkey, destTokenProgram.pubkey);
  if (destAccount.pubkey !== expectedDestAta) return null;

  const sell = resolveMintAsset(sourceMint.pubkey, sourceAccount.pubkey, context);
  const buy = resolveMintAsset(destMint.pubkey, destAccount.pubkey, context);
  if (!sell || !buy) return null;

  return buildDecodedDetails({
    variant: "route_v2",
    user: user.pubkey,
    sourceAccount: sourceAccount.pubkey,
    destAccount: destAccount.pubkey,
    sourceTokenProgram: sourceTokenProgram.pubkey,
    destTokenProgram: destTokenProgram.pubkey,
    sell,
    buy,
    inAmount,
    quotedOutAmount,
    slippageBps,
    venues,
  });
}

function decodeSharedAccountsRouteV2(
  ix: Ix,
  cursor: ByteCursor,
  context: SwapDecodeContext,
): DecodedSwapDetails | null {
  if (ix.keys.length <= 12) return null;
  const authorityId = cursor.u8();
  const inAmount = cursor.u64();
  const quotedOutAmount = cursor.u64();
  const slippageBps = cursor.u16();
  const platformFeeBps = cursor.u16();
  const positiveSlippageBps = cursor.u16();
  const venues = readRoutePlanV2(cursor);
  if (!venues) return null;
  cursor.end();
  if (!validExactInParams(inAmount, slippageBps, platformFeeBps, positiveSlippageBps)) return null;

  const programAuth = ix.keys[0]!;
  const user = ix.keys[1]!;
  const sourceAccount = ix.keys[2]!;
  const programSourceAccount = ix.keys[3]!;
  const programDestAccount = ix.keys[4]!;
  const destAccount = ix.keys[5]!;
  const sourceMint = ix.keys[6]!;
  const destMint = ix.keys[7]!;
  const sourceTokenProgram = ix.keys[8]!;
  const destTokenProgram = ix.keys[9]!;
  const eventAuthority = ix.keys[10]!;
  const program = ix.keys[11]!;

  if (!isFixedReadonly(programAuth, jupiterProgramAuthority(authorityId))) return null;
  if (!user.isSigner) return null;
  if (
    !isWritableNonSigner(sourceAccount) ||
    !isWritableNonSigner(programSourceAccount) ||
    !isWritableNonSigner(programDestAccount) ||
    !isWritableNonSigner(destAccount)
  ) {
    return null;
  }
  if (!isReadonlyNonSigner(sourceMint) || !isReadonlyNonSigner(destMint)) return null;
  if (!TOKEN_PROGRAMS.has(sourceTokenProgram.pubkey) || !isReadonlyNonSigner(sourceTokenProgram)) return null;
  if (!TOKEN_PROGRAMS.has(destTokenProgram.pubkey) || !isReadonlyNonSigner(destTokenProgram)) return null;
  if (!isFixedReadonly(eventAuthority, JUPITER_EVENT_AUTHORITY) || !isFixedReadonly(program, JUPITER_AGGREGATOR_PROGRAM_ID)) {
    return null;
  }
  if (!validRemainingSigners(ix.keys, 12, user.pubkey)) return null;
  if (sourceAccount.pubkey === destAccount.pubkey) return null;

  const expectedProgSrc = associatedTokenAddress(programAuth.pubkey, sourceMint.pubkey, sourceTokenProgram.pubkey);
  const expectedProgDst = associatedTokenAddress(programAuth.pubkey, destMint.pubkey, destTokenProgram.pubkey);
  const expectedUserDst = associatedTokenAddress(user.pubkey, destMint.pubkey, destTokenProgram.pubkey);
  if (
    programSourceAccount.pubkey !== expectedProgSrc ||
    programDestAccount.pubkey !== expectedProgDst ||
    destAccount.pubkey !== expectedUserDst
  ) {
    return null;
  }

  const sell = resolveMintAsset(sourceMint.pubkey, sourceAccount.pubkey, context);
  const buy = resolveMintAsset(destMint.pubkey, destAccount.pubkey, context);
  if (!sell || !buy) return null;

  return buildDecodedDetails({
    variant: "shared_accounts_route_v2",
    user: user.pubkey,
    sourceAccount: sourceAccount.pubkey,
    destAccount: destAccount.pubkey,
    sourceTokenProgram: sourceTokenProgram.pubkey,
    destTokenProgram: destTokenProgram.pubkey,
    sell,
    buy,
    inAmount,
    quotedOutAmount,
    slippageBps,
    venues,
  });
}

/**
 * Decodes a Jupiter Aggregator v6 exact-in swap instruction into full details.
 * Never throws: any unsupported, redirected, fee-bearing, metadata-incomplete, or
 * malformed instruction returns `null`.
 */
export function decodeSwapDetails(ix: Ix, context: SwapDecodeContext = {}): DecodedSwapDetails | null {
  try {
    if (ix.programId !== JUPITER_AGGREGATOR_PROGRAM_ID) return null;
    const bytes = decodeCanonicalBase64(ix.dataB64);
    if (bytes.length < 8) return null;
    const cursor = new ByteCursor(bytes);
    const discriminator = cursor.take(8);
    if (bytesEqual(discriminator, ROUTE_DISC)) return decodeRouteV1(ix, cursor, context);
    if (bytesEqual(discriminator, SHARED_ACCOUNTS_ROUTE_DISC)) {
      return decodeSharedAccountsRouteV1(ix, cursor, context);
    }
    if (bytesEqual(discriminator, ROUTE_V2_DISC)) return decodeRouteV2(ix, cursor, context);
    if (bytesEqual(discriminator, SHARED_ACCOUNTS_ROUTE_V2_DISC)) {
      return decodeSharedAccountsRouteV2(ix, cursor, context);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Decodes a Jupiter Aggregator v6 exact-in swap instruction into a contract `DecodedAction` (`kind: "swap"`).
 * Never throws; returns `null` when unrecognized or unsafe.
 */
export function decodeSwap(ix: Ix, context: SwapDecodeContext = {}): SwapAction | null {
  return decodeSwapDetails(ix, context)?.action ?? null;
}

/**
 * `InstructionDecoder`-compatible adapter for `@opensquadron/decode`'s `DecoderRegistry`:
 * `registry.register(JUPITER_AGGREGATOR_PROGRAM_ID, decodeSwapInstruction)`.
 */
export function decodeSwapInstruction(ix: Ix, context: SwapDecodeContext = {}): SwapDecodeResult | null {
  const action = decodeSwap(ix, context);
  return action ? { actions: [action], flags: [] } : null;
}
