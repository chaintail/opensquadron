/**
 * Quote-drift re-check against a proposal's frozen minimum and simulated-output verification.
 *
 * Every comparison uses exact `BigInt` integer math (no floating point). Adverse shortfalls
 * round up (`roundUp`) so drift is never understated; favorable headroom rounds down (`roundDown`)
 * so safety margin is never overstated.
 */
import type { Address, Exact, U64 } from "@opensquadron/contracts";
import { ceilDiv, parseU64, rawToExact } from "./bytes.ts";
import { assertRouteAllowed } from "./gate.ts";
import {
  BPS_DENOMINATOR,
  DEFAULT_SIMULATION_MAX_DRIFT_BPS,
  SwapRefusalError,
  WSOL_MINT,
} from "./types.ts";
import type {
  JupiterQuoteResponse,
  SwapGatePolicy,
  SwapRefusal,
} from "./types.ts";
import type { JupiterSwapClient } from "./client.ts";

export interface QuoteDriftInput {
  /** Minimum output raw units frozen into the proposal's swap instruction. */
  readonly frozenMinOutRaw: U64 | bigint;
  /** Latest quoted output raw units from a fresh Jupiter quote. */
  readonly freshOutRaw: U64 | bigint;
  /** Original quoted output raw units when the proposal was created (optional, for drift bps). */
  readonly originalQuotedOutRaw?: U64 | bigint;
  /** Optional fresh minimum received raw units. */
  readonly freshMinOutRaw?: U64 | bigint;
  /** Optional ceiling on adverse drift vs `originalQuotedOutRaw` in bps (0..10_000). */
  readonly maxAdverseDriftBps?: number;
  /** Optional output token decimals for exact human-readable deltas. */
  readonly buyDecimals?: number;
}

export interface QuoteDriftCheck {
  readonly ok: boolean;
  readonly status: "within_minimum" | "below_frozen_minimum" | "adverse_drift_exceeded";
  readonly willLikelyFailOnChain: boolean;
  readonly frozenMinOutRaw: U64;
  readonly freshOutRaw: U64;
  readonly originalQuotedOutRaw?: U64;
  readonly shortfallBelowFrozenMinRaw: U64;
  readonly headroomAboveFrozenMinRaw: U64;
  /** Favorable headroom above `frozenMinOutRaw` in bps (`roundDown`). */
  readonly headroomBps: number;
  /** Adverse drop vs `originalQuotedOutRaw` in bps (`roundUp`); 0 if fresh >= original. */
  readonly adverseDriftBps?: number;
  /** Favorable gain vs `originalQuotedOutRaw` in bps (`roundDown`); 0 if fresh <= original. */
  readonly favorableDriftBps?: number;
  readonly frozenMinExact?: Exact;
  readonly freshOutExact?: Exact;
  readonly refusal?: Extract<SwapRefusal, { code: "QUOTE_DRIFT_BELOW_MINIMUM" }>;
}

/**
 * Re-checks a fresh market quote against the swap proposal's frozen minimum output.
 * Fails when the fresh quote drops below `frozenMinOutRaw` (on-chain slippage revert risk)
 * or exceeds an explicit `maxAdverseDriftBps` bound against the original quote.
 */
export function checkQuoteDrift(input: QuoteDriftInput): QuoteDriftCheck {
  const frozenMin = parseU64(input.frozenMinOutRaw, "frozenMinOutRaw");
  const freshOut = parseU64(input.freshOutRaw, "freshOutRaw");
  const originalQuoted =
    input.originalQuotedOutRaw === undefined
      ? undefined
      : parseU64(input.originalQuotedOutRaw, "originalQuotedOutRaw");

  if (
    input.maxAdverseDriftBps !== undefined &&
    (!Number.isInteger(input.maxAdverseDriftBps) ||
      input.maxAdverseDriftBps < 0 ||
      input.maxAdverseDriftBps > BPS_DENOMINATOR)
  ) {
    throw new Error(`Invalid maxAdverseDriftBps ${String(input.maxAdverseDriftBps)}`);
  }

  const shortfall = freshOut < frozenMin ? frozenMin - freshOut : 0n;
  const headroom = freshOut >= frozenMin ? freshOut - frozenMin : 0n;
  // Explicit roundDown: never overstate headroom above the frozen minimum.
  const headroomBps = frozenMin > 0n ? Number((headroom * BigInt(BPS_DENOMINATOR)) / frozenMin) : 0;

  let adverseDriftBps: number | undefined;
  let favorableDriftBps: number | undefined;
  if (originalQuoted !== undefined && originalQuoted > 0n) {
    if (freshOut < originalQuoted) {
      // Explicit roundUp: never understate adverse price drift.
      adverseDriftBps = Number(ceilDiv((originalQuoted - freshOut) * BigInt(BPS_DENOMINATOR), originalQuoted));
      favorableDriftBps = 0;
    } else {
      adverseDriftBps = 0;
      // Explicit roundDown: never overstate favorable drift.
      favorableDriftBps = Number(((freshOut - originalQuoted) * BigInt(BPS_DENOMINATOR)) / originalQuoted);
    }
  }

  const exactFields =
    input.buyDecimals !== undefined
      ? {
          frozenMinExact: rawToExact(frozenMin, input.buyDecimals),
          freshOutExact: rawToExact(freshOut, input.buyDecimals),
        }
      : {};

  if (freshOut < frozenMin) {
    const refusal: Extract<SwapRefusal, { code: "QUOTE_DRIFT_BELOW_MINIMUM" }> = {
      code: "QUOTE_DRIFT_BELOW_MINIMUM",
      message: `Fresh quote output ${freshOut.toString()} fell below the proposal's frozen minimum ${frozenMin.toString()} by ${shortfall.toString()} raw units; re-propose instead of executing`,
      frozenMinOutRaw: frozenMin.toString(),
      freshOutRaw: freshOut.toString(),
      ...(originalQuoted !== undefined ? { originalQuotedOutRaw: originalQuoted.toString() } : {}),
      shortfallRaw: shortfall.toString(),
      ...(adverseDriftBps !== undefined ? { driftBps: adverseDriftBps } : {}),
      ...(input.maxAdverseDriftBps !== undefined ? { maxDriftBps: input.maxAdverseDriftBps } : {}),
    };
    return {
      ok: false,
      status: "below_frozen_minimum",
      willLikelyFailOnChain: true,
      frozenMinOutRaw: frozenMin.toString(),
      freshOutRaw: freshOut.toString(),
      ...(originalQuoted !== undefined ? { originalQuotedOutRaw: originalQuoted.toString() } : {}),
      shortfallBelowFrozenMinRaw: shortfall.toString(),
      headroomAboveFrozenMinRaw: "0",
      headroomBps: 0,
      ...(adverseDriftBps !== undefined ? { adverseDriftBps } : {}),
      ...(favorableDriftBps !== undefined ? { favorableDriftBps } : {}),
      ...exactFields,
      refusal,
    };
  }

  if (
    input.maxAdverseDriftBps !== undefined &&
    originalQuoted !== undefined &&
    originalQuoted > 0n &&
    freshOut * BigInt(BPS_DENOMINATOR) < originalQuoted * BigInt(BPS_DENOMINATOR - input.maxAdverseDriftBps)
  ) {
    const quoteShortfall = originalQuoted - freshOut;
    const refusal: Extract<SwapRefusal, { code: "QUOTE_DRIFT_BELOW_MINIMUM" }> = {
      code: "QUOTE_DRIFT_BELOW_MINIMUM",
      message: `Fresh quote output ${freshOut.toString()} drifted ${adverseDriftBps ?? 0} bps below original quote ${originalQuoted.toString()}, exceeding the ${input.maxAdverseDriftBps} bps drift cap`,
      frozenMinOutRaw: frozenMin.toString(),
      freshOutRaw: freshOut.toString(),
      originalQuotedOutRaw: originalQuoted.toString(),
      shortfallRaw: quoteShortfall.toString(),
      ...(adverseDriftBps !== undefined ? { driftBps: adverseDriftBps } : {}),
      maxDriftBps: input.maxAdverseDriftBps,
    };
    return {
      ok: false,
      status: "adverse_drift_exceeded",
      willLikelyFailOnChain: false,
      frozenMinOutRaw: frozenMin.toString(),
      freshOutRaw: freshOut.toString(),
      originalQuotedOutRaw: originalQuoted.toString(),
      shortfallBelowFrozenMinRaw: "0",
      headroomAboveFrozenMinRaw: headroom.toString(),
      headroomBps,
      ...(adverseDriftBps !== undefined ? { adverseDriftBps } : {}),
      ...(favorableDriftBps !== undefined ? { favorableDriftBps } : {}),
      ...exactFields,
      refusal,
    };
  }

  return {
    ok: true,
    status: "within_minimum",
    willLikelyFailOnChain: false,
    frozenMinOutRaw: frozenMin.toString(),
    freshOutRaw: freshOut.toString(),
    ...(originalQuoted !== undefined ? { originalQuotedOutRaw: originalQuoted.toString() } : {}),
    shortfallBelowFrozenMinRaw: "0",
    headroomAboveFrozenMinRaw: headroom.toString(),
    headroomBps,
    ...(adverseDriftBps !== undefined ? { adverseDriftBps } : {}),
    ...(favorableDriftBps !== undefined ? { favorableDriftBps } : {}),
    ...exactFields,
  };
}

/** Throws `SwapRefusalError` (`QUOTE_DRIFT_BELOW_MINIMUM`) if quote drift check fails. */
export function assertQuoteDrift(input: QuoteDriftInput): QuoteDriftCheck {
  const result = checkQuoteDrift(input);
  if (!result.ok) throw new SwapRefusalError(result.refusal!);
  return result;
}

export interface SimulatedOutputInput {
  readonly quotedOutRaw: U64 | bigint;
  readonly frozenMinOutRaw: U64 | bigint;
  readonly simulatedOutRaw: U64 | bigint;
  /** Maximum allowed shortfall below `quotedOutRaw`, in bps. Default 100 (1.00%). */
  readonly maxBelowQuoteBps?: number;
}

export interface SimulatedOutputCheck {
  readonly ok: boolean;
  readonly quotedOutRaw: U64;
  readonly frozenMinOutRaw: U64;
  readonly simulatedOutRaw: U64;
  readonly meetsFrozenMinimum: boolean;
  /** Exact shortfall below `quotedOutRaw` in bps (`roundUp`); 0 when simulated >= quoted. */
  readonly belowQuoteBps: number;
  readonly maxBelowQuoteBps: number;
  readonly refusal?: Extract<SwapRefusal, { code: "SIMULATION_OUTPUT_TOO_LOW" }>;
}

/**
 * Verifies simulated swap output against BOTH the frozen minimum and a maximum shortfall
 * relative to the quoted output (default 100 bps = 1%). Refuses to send if either fails.
 */
export function checkSimulatedOutput(input: SimulatedOutputInput): SimulatedOutputCheck {
  const quotedOut = parseU64(input.quotedOutRaw, "quotedOutRaw");
  const frozenMin = parseU64(input.frozenMinOutRaw, "frozenMinOutRaw");
  const simulatedOut = parseU64(input.simulatedOutRaw, "simulatedOutRaw");
  const maxBelowQuoteBps = input.maxBelowQuoteBps ?? DEFAULT_SIMULATION_MAX_DRIFT_BPS;

  if (!Number.isInteger(maxBelowQuoteBps) || maxBelowQuoteBps < 0 || maxBelowQuoteBps > BPS_DENOMINATOR) {
    throw new Error(`Invalid maxBelowQuoteBps ${String(maxBelowQuoteBps)}`);
  }
  if (quotedOut === 0n) {
    throw new Error("Quoted output amount must be positive");
  }

  const meetsFrozenMinimum = simulatedOut >= frozenMin;
  // Explicit roundUp: never understate shortfall below the quote.
  const belowQuoteBps =
    simulatedOut < quotedOut
      ? Number(ceilDiv((quotedOut - simulatedOut) * BigInt(BPS_DENOMINATOR), quotedOut))
      : 0;
  const withinQuoteBand =
    simulatedOut * BigInt(BPS_DENOMINATOR) >= quotedOut * BigInt(BPS_DENOMINATOR - maxBelowQuoteBps);

  if (!meetsFrozenMinimum || !withinQuoteBand) {
    const shortfallRaw =
      !meetsFrozenMinimum
        ? frozenMin - simulatedOut
        : quotedOut > simulatedOut
          ? quotedOut - simulatedOut
          : 0n;
    const reason = !meetsFrozenMinimum
      ? `Simulated swap output ${simulatedOut.toString()} is below frozen minimum ${frozenMin.toString()}`
      : `Simulated swap output ${simulatedOut.toString()} is ${belowQuoteBps} bps below quoted ${quotedOut.toString()} (limit ${maxBelowQuoteBps} bps)`;
    const refusal: Extract<SwapRefusal, { code: "SIMULATION_OUTPUT_TOO_LOW" }> = {
      code: "SIMULATION_OUTPUT_TOO_LOW",
      message: `${reason}; refusing to send`,
      quotedOutRaw: quotedOut.toString(),
      frozenMinOutRaw: frozenMin.toString(),
      simulatedOutRaw: simulatedOut.toString(),
      shortfallRaw: shortfallRaw.toString(),
      belowQuoteBps,
      maxBelowQuoteBps,
    };
    return {
      ok: false,
      quotedOutRaw: quotedOut.toString(),
      frozenMinOutRaw: frozenMin.toString(),
      simulatedOutRaw: simulatedOut.toString(),
      meetsFrozenMinimum,
      belowQuoteBps,
      maxBelowQuoteBps,
      refusal,
    };
  }

  return {
    ok: true,
    quotedOutRaw: quotedOut.toString(),
    frozenMinOutRaw: frozenMin.toString(),
    simulatedOutRaw: simulatedOut.toString(),
    meetsFrozenMinimum: true,
    belowQuoteBps,
    maxBelowQuoteBps,
  };
}

/** Throws `SwapRefusalError` (`SIMULATION_OUTPUT_TOO_LOW`) if simulated output fails bounds. */
export function assertSimulatedOutput(input: SimulatedOutputInput): SimulatedOutputCheck {
  const result = checkSimulatedOutput(input);
  if (!result.ok) throw new SwapRefusalError(result.refusal!);
  return result;
}

export interface RecheckQuoteDriftInput {
  readonly taker: Address;
  readonly sellMint: Address | "SOL";
  readonly buyMint: Address | "SOL";
  readonly sellAmountRaw: U64;
  readonly frozenMinOutRaw: U64;
  readonly originalQuotedOutRaw?: U64;
  readonly slippageBps: number;
  readonly buyDecimals?: number;
  readonly onlyDirectRoutes?: boolean;
  readonly maxAdverseDriftBps?: number;
  readonly constrainQuoteToAllowList?: boolean;
}

export interface RecheckQuoteDriftResult {
  readonly drift: QuoteDriftCheck;
  readonly freshQuote: JupiterQuoteResponse;
  readonly routeLabels: readonly string[];
}

/**
 * Fetches a fresh Jupiter quote on the keyless endpoint, verifies the route against the G-S1
 * allow-list, and checks quote drift against the proposal's frozen minimum.
 */
export async function recheckProposalQuoteDrift(
  deps: { client: JupiterSwapClient; policy: SwapGatePolicy },
  input: RecheckQuoteDriftInput,
): Promise<RecheckQuoteDriftResult> {
  const inputMint = input.sellMint === "SOL" ? WSOL_MINT : input.sellMint;
  const outputMint = input.buyMint === "SOL" ? WSOL_MINT : input.buyMint;
  const { quote: freshQuote } = await deps.client.build({
    taker: input.taker,
    wrapAndUnwrapSol: input.sellMint === "SOL" || input.buyMint === "SOL",
    inputMint,
    outputMint,
    amount: input.sellAmountRaw,
    slippageBps: input.slippageBps,
    ...(input.onlyDirectRoutes ? { onlyDirectRoutes: true } : {}),
    ...(input.constrainQuoteToAllowList !== false ? { dexes: [...deps.policy.allowedLabels] } : {}),
  });
  const { routeLabels } = assertRouteAllowed(freshQuote, deps.policy);
  const drift = checkQuoteDrift({
    frozenMinOutRaw: input.frozenMinOutRaw,
    freshOutRaw: freshQuote.outAmount,
    ...(input.originalQuotedOutRaw !== undefined ? { originalQuotedOutRaw: input.originalQuotedOutRaw } : {}),
    ...(input.maxAdverseDriftBps !== undefined ? { maxAdverseDriftBps: input.maxAdverseDriftBps } : {}),
    ...(input.buyDecimals !== undefined ? { buyDecimals: input.buyDecimals } : {}),
  });
  return { drift, freshQuote, routeLabels };
}
