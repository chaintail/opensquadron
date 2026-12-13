import { TOKEN_PROGRAM } from "@opensquadron/solana";
import type { Address, U64 } from "@opensquadron/contracts";
import { decodeCanonicalBase64, isValidAddress, minimumOutRaw, parseU64 } from "./bytes.ts";
import type { JupiterBuild, JupiterBuildQuery } from "./client.ts";
import { ASSOCIATED_TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, JUPITER_AGGREGATOR_PROGRAM_ID, SYSTEM_PROGRAM_ID, SwapRefusalError } from "./types.ts";
import type { JupiterApiInstruction, JupiterRoutePlanStep } from "./types.ts";

function invalid(reason: string): never {
  throw new SwapRefusalError({ code: "UNSAFE_INSTRUCTIONS", message: "Invalid Jupiter build response.", reason });
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("object");
  return value as Record<string, unknown>;
}

function array(value: unknown, bound: number): unknown[] {
  if (!Array.isArray(value) || value.length > bound) invalid("array");
  return value;
}

function key(value: unknown): Address {
  if (!isValidAddress(value)) invalid("address");
  return value;
}

function integer(value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) invalid("integer");
  return value;
}

function amount(value: unknown, zero = false): U64 {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) invalid("amount");
  try {
    if (parseU64(value, "amount") === 0n && !zero) invalid("amount");
  } catch { invalid("amount"); }
  return value;
}

function instruction(value: unknown): JupiterApiInstruction {
  const raw = object(value);
  const programId = key(raw.programId);
  const accounts = array(raw.accounts, 64).map(item => {
    const meta = object(item);
    if (typeof meta.isSigner !== "boolean" || typeof meta.isWritable !== "boolean") invalid("accountFlags");
    return { pubkey: key(meta.pubkey), isSigner: meta.isSigner, isWritable: meta.isWritable };
  });
  if (typeof raw.data !== "string" || raw.data.length > 1644) invalid("instructionData");
  try { decodeCanonicalBase64(raw.data); } catch { invalid("instructionData"); }
  return { programId, accounts, data: raw.data };
}

function hop(value: unknown): JupiterRoutePlanStep {
  const row = object(value);
  const info = object(row.swapInfo);
  const label = info.label;
  if (typeof label !== "string" || label.length < 1 || label.length > 64 || label !== label.trim()) invalid("label");
  const bps = integer(row.bps, 10_000);
  if (bps === 0 || (row.percent != null && row.percent !== bps / 100)) invalid("routeShare");
  if ((info.feeAmount == null) !== (info.feeMint == null)) invalid("routeFee");
  return {
    bps, ...(row.percent != null ? { percent: bps / 100 } : {}),
    swapInfo: {
      ammKey: key(info.ammKey), label, inputMint: key(info.inputMint), outputMint: key(info.outputMint),
      inAmount: amount(info.inAmount), outAmount: amount(info.outAmount),
      ...(info.feeAmount != null ? { feeAmount: amount(info.feeAmount, true), feeMint: key(info.feeMint) } : {}),
    },
  };
}

/** One exact-in quote and its instructions are parsed together, including the canonical bps split.
 * The lookup values and blockhash are untrusted hints. Only table addresses survive parsing.
 */
export function parseJupiterBuild(payload: unknown, request: JupiterBuildQuery): JupiterBuild {
  const result = object(payload);
  if (result.transactionVersion !== 0 || result.swapMode !== "ExactIn" || result.inputMint !== request.inputMint ||
      result.outputMint !== request.outputMint || result.slippageBps !== request.slippageBps ||
      amount(result.inAmount) !== request.amount || result.error != null || result.platformFee != null ||
      result.tipInstruction != null || result.tokenLedgerInstruction != null ||
      result.feeAccount != null || result.addressLookupTableAddresses != null || result.instructions != null ||
      result.transaction != null || result.swapTransaction != null || result.positiveSlippageFee != null ||
      (result.taker != null && result.taker !== request.taker) ||
      (result.instructionVersion != null && result.instructionVersion !== "V2") ||
      (result.platformFeeBps != null && result.platformFeeBps !== 0)) invalid("requestedSwap");
  const outAmount = amount(result.outAmount);
  const threshold = amount(result.otherAmountThreshold);
  const minimum = minimumOutRaw(outAmount, request.slippageBps);
  // /build reports the ceiling. The program actually protects the floor.
  if (minimum <= 0n || BigInt(threshold) !== BigInt(outAmount) - BigInt(outAmount) * BigInt(request.slippageBps) / 10_000n) {
    invalid("minimum");
  }
  const price = result.priceImpactPct;
  if (price != null && (typeof price !== "string" || !/^-?(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{1,36})?$/.test(price))) invalid("impact");
  const routePlan = array(result.routePlan, 16).map(hop);
  if (!routePlan.length) invalid("missingRoute");
  const computeBudgetInstructions = array(result.computeBudgetInstructions, 4).map(instruction);
  for (const ix of computeBudgetInstructions) {
    const bytes = decodeCanonicalBase64(ix.data);
    if (ix.programId !== COMPUTE_BUDGET_PROGRAM_ID || ix.accounts.length ||
        !((bytes[0] === 3 && bytes.length === 9) || (bytes[0] === 2 && bytes.length === 5))) invalid("budget");
  }
  const setupInstructions = array(result.setupInstructions, 4).map(instruction);
  if (setupInstructions.some(ix => ![ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM, SYSTEM_PROGRAM_ID].includes(ix.programId))) {
    invalid("setup");
  }
  const swapInstruction = instruction(result.swapInstruction);
  if (swapInstruction.programId !== JUPITER_AGGREGATOR_PROGRAM_ID) invalid("aggregator");
  const cleanupInstruction = result.cleanupInstruction === null ? null : instruction(result.cleanupInstruction);
  if (cleanupInstruction && cleanupInstruction.programId !== TOKEN_PROGRAM) invalid("cleanup");
  if (array(result.otherInstructions, 1).length > 0) invalid("otherInstructions");
  const hints = result.addressesByLookupTableAddress === null ? {} : object(result.addressesByLookupTableAddress);
  if (Object.keys(hints).length > 16) invalid("lookupCount");
  const addressLookupTableAddresses = Object.entries(hints).map(([id, entries]) => {
    array(entries, 256).forEach(key);
    return key(id);
  });
  const meta = object(result.blockhashWithMetadata);
  const hash = array(meta.blockhash, 32);
  if (hash.length !== 32 || integer(meta.lastValidBlockHeight, Number.MAX_SAFE_INTEGER) === 0) invalid("blockhash");
  hash.forEach(byte => integer(byte, 255));
  const stamp = object(meta.fetchedAt);
  const fetchedAt = integer(stamp.secs_since_epoch, 253_402_300_799) * 1_000 +
    Math.floor(integer(stamp.nanos_since_epoch, 999_999_999) / 1_000_000);
  if (!fetchedAt) invalid("timestamp");
  return {
    quote: {
      inputMint: request.inputMint, outputMint: request.outputMint, inAmount: request.amount,
      outAmount, otherAmountThreshold: threshold, swapMode: "ExactIn", slippageBps: request.slippageBps,
      platformFee: null, routePlan, fetchedAt, ...(typeof price === "string" ? { priceImpactPct: price } : {}),
    },
    swapInstructions: {
      computeBudgetInstructions, setupInstructions, swapInstruction, cleanupInstruction, otherInstructions: [],
      addressLookupTableAddresses,
    },
  };
}
