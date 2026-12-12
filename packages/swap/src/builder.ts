/**
 * Swap builder: Jupiter aggregator route to Squads `InnerPlan`.
 *
 * Enforces the G-S1 DEX allow-list with typed refusals, strips compute-budget and tip
 * instructions, carries lookup tables, retries with direct routes as the second try,
 * and self-verifies the built swap instruction through `decodeSwapDetails`.
 */
import {
  AssetRefSchema,
  BuildEnvSchema,
  InnerPlanSchema,
  U64Schema,
} from "@opensquadron/contracts";
import type { Address, AssetRef, InnerPlan } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { minimumOutRaw, parseU64 } from "./bytes.ts";
import { createJupiterClient } from "./client.ts";
import type { JupiterClientOptions, JupiterSwapClient } from "./client.ts";
import { verifyVaultSwap } from "./vaultRoute.ts";
import { decodeSwapDetails } from "./decode.ts";
import {
  assertDecodedVenuesAllowed,
  assertRouteAllowed,
  assertSwapInstructionProgramsAllowed,
  parseSwapGate,
} from "./gate.ts";
import { prepareSwapInstructions } from "./instructions.ts";
import {
  DEFAULT_MAX_ACCOUNTS,
  DEFAULT_MAX_SLIPPAGE_BPS,
  isSwapRefusalError,
  SwapRefusalError,
  WSOL_MINT,
} from "./types.ts";
import type {
  JupiterQuoteResponse,
  JupiterSwapInstructionsResponse,
  SwapAttemptSummary,
  SwapBuildRequest,
  SwapDecodeContext,
  SwapGatePolicy,
  SwapPlanResult,
  SwapRefusal,
  SwapRefusalCode,
} from "./types.ts";

const RETRYABLE_FIRST_TRY_CODES: ReadonlySet<SwapRefusalCode> = new Set<SwapRefusalCode>([
  "DEX_NOT_ALLOWED",
  "MESSAGE_TOO_LARGE",
  "ROUTE_UNAVAILABLE",
]);

function toSplAsset(asset: AssetRef): AssetRef {
  if (asset.mint === "SOL") {
    return { mint: WSOL_MINT, symbol: asset.symbol ?? "SOL", decimals: asset.decimals };
  }
  return asset;
}

function validateRequest(request: SwapBuildRequest, maxAllowedSlippageBps: number): {
  sellSpl: AssetRef;
  buySpl: AssetRef;
  sellAmountRaw: bigint;
  minBuyRaw?: bigint;
  sellIsNativeSol: boolean;
  buyIsNativeSol: boolean;
} {
  BuildEnvSchema.parse(request.env);
  AssetRefSchema.parse(request.sell);
  AssetRefSchema.parse(request.buy);
  U64Schema.parse(request.sellAmount);
  if (request.minBuyAmount !== undefined) U64Schema.parse(request.minBuyAmount);

  if (
    !Number.isInteger(request.maxSlippageBps) ||
    request.maxSlippageBps < 0 ||
    request.maxSlippageBps > maxAllowedSlippageBps
  ) {
    throw new SwapRefusalError({
      code: "SLIPPAGE_OUT_OF_RANGE",
      message: `Slippage ${String(request.maxSlippageBps)} bps is outside [0, ${maxAllowedSlippageBps}]`,
      slippageBps: request.maxSlippageBps,
      maxSlippageBps: maxAllowedSlippageBps,
    });
  }

  const sellAmountRaw = parseU64(request.sellAmount, "sellAmount");
  if (sellAmountRaw <= 0n) {
    throw new SwapRefusalError({
      code: "ROUTE_UNAVAILABLE",
      message: "Swap sellAmount must be positive",
    });
  }
  const minBuyRaw =
    request.minBuyAmount === undefined ? undefined : parseU64(request.minBuyAmount, "minBuyAmount");

  const sellIsNativeSol = request.sell.mint === "SOL";
  const buyIsNativeSol = request.buy.mint === "SOL";
  const sellSpl = toSplAsset(request.sell);
  const buySpl = toSplAsset(request.buy);
  if (sellSpl.mint === buySpl.mint) {
    throw new SwapRefusalError({
      code: "ROUTE_UNAVAILABLE",
      message: "Swap sell and buy assets cannot share the same mint",
    });
  }
  return {
    sellSpl,
    buySpl,
    sellAmountRaw,
    ...(minBuyRaw !== undefined ? { minBuyRaw } : {}),
    sellIsNativeSol,
    buyIsNativeSol,
  };
}

function validateQuoteResponse(
  quote: JupiterQuoteResponse,
  expected: { sellSplMint: Address; buySplMint: Address; sellAmountRaw: bigint; slippageBps: number },
): bigint {
  if (!quote || typeof quote !== "object") {
    throw new SwapRefusalError({ code: "API_ERROR", message: "Missing Jupiter quote response" });
  }
  if (quote.swapMode !== "ExactIn") {
    throw new SwapRefusalError({
      code: "UNSAFE_INSTRUCTIONS",
      message: `Only ExactIn swaps are supported, received swapMode=${String(quote.swapMode)}`,
      reason: "unsupportedSwapMode",
    });
  }
  if (quote.platformFee !== null && quote.platformFee !== undefined) {
    throw new SwapRefusalError({
      code: "UNSAFE_INSTRUCTIONS",
      message: "Platform fees are not permitted on vault swaps",
      reason: "platformFeePresent",
    });
  }
  if (quote.inputMint !== expected.sellSplMint || quote.outputMint !== expected.buySplMint) {
    throw new SwapRefusalError({
      code: "DECODE_MISMATCH",
      message: `Jupiter quote mints (${quote.inputMint} -> ${quote.outputMint}) do not match requested pair`,
      reason: "quoteMintMismatch",
    });
  }
  const inAmount = parseU64(quote.inAmount, "quote.inAmount");
  if (inAmount !== expected.sellAmountRaw) {
    throw new SwapRefusalError({
      code: "DECODE_MISMATCH",
      message: `Jupiter quote inAmount ${inAmount.toString()} disagrees with requested ${expected.sellAmountRaw.toString()}`,
      reason: "quoteInAmountMismatch",
    });
  }
  const outAmount = parseU64(quote.outAmount, "quote.outAmount");
  if (outAmount <= 0n) {
    throw new SwapRefusalError({
      code: "ROUTE_UNAVAILABLE",
      message: "Jupiter quote returned zero output amount",
    });
  }
  if (quote.slippageBps !== expected.slippageBps) {
    throw new SwapRefusalError({
      code: "DECODE_MISMATCH",
      message: `Jupiter quote slippageBps ${String(quote.slippageBps)} disagrees with requested ${expected.slippageBps}`,
      reason: "quoteSlippageMismatch",
    });
  }
  return outAmount;
}

function buildDecodeContext(vault: Address, sellSpl: AssetRef, buySpl: AssetRef): SwapDecodeContext {
  const assets = new Map<Address, AssetRef>([
    [sellSpl.mint, sellSpl],
    [buySpl.mint, buySpl],
  ]);
  const tokenAccounts = new Map<Address, AssetRef>();
  for (const tokenProgram of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM] as const) {
    tokenAccounts.set(associatedTokenAddress(vault, sellSpl.mint, tokenProgram), sellSpl);
    tokenAccounts.set(associatedTokenAddress(vault, buySpl.mint, tokenProgram), buySpl);
  }
  return { assets, tokenAccounts };
}

export interface BuildSwapFromQuoteInput {
  readonly policy: SwapGatePolicy;
  readonly request: SwapBuildRequest;
  readonly quote: JupiterQuoteResponse;
  readonly swapInstructions: JupiterSwapInstructionsResponse;
  readonly attempt?: "routed" | "direct" | "direct-fallback";
  readonly attempts?: readonly SwapAttemptSummary[];
  readonly maxAllowedSlippageBps?: number;
}

/**
 * Pure offline builder: validates a Jupiter quote + swap-instructions response against
 * the G-S1 DEX allow-list, strips compute-budget & tip instructions, carries lookup tables,
 * self-decodes the built swap instruction, and emits a validated `InnerPlan`.
 */
export function buildSwapPlanFromQuote(input: BuildSwapFromQuoteInput): SwapPlanResult {
  const { policy, request, quote, swapInstructions } = input;
  const maxAllowedSlippageBps = input.maxAllowedSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS;
  const { sellSpl, buySpl, sellAmountRaw, minBuyRaw, sellIsNativeSol, buyIsNativeSol } = validateRequest(
    request,
    maxAllowedSlippageBps,
  );

  const outAmountRaw = validateQuoteResponse(quote, {
    sellSplMint: sellSpl.mint,
    buySplMint: buySpl.mint,
    sellAmountRaw,
    slippageBps: request.maxSlippageBps,
  });

  // 1. Enforce G-S1 DEX allow-list on quote hops.
  const { routeLabels } = assertRouteAllowed(quote, policy);

  // 2. Compute frozen minimum output with explicit roundDown (matches Jupiter v6 + Android decoder).
  const frozenMinOutRaw = minimumOutRaw(outAmountRaw, request.maxSlippageBps);
  if (minBuyRaw !== undefined && frozenMinOutRaw < minBuyRaw) {
    throw new SwapRefusalError({
      code: "MIN_BUY_NOT_MET",
      message: `Swap frozen minimum ${frozenMinOutRaw.toString()} is below caller floor ${minBuyRaw.toString()}`,
      requiredMinBuyRaw: minBuyRaw.toString(),
      frozenMinOutRaw: frozenMinOutRaw.toString(),
    });
  }

  // 3. Strip compute-budget and tip instructions, validate vault safety, carry lookup tables.
  const prepared = prepareSwapInstructions({
    swapResponse: swapInstructions,
    vault: request.env.vault,
    sellSplMint: sellSpl.mint,
    buySplMint: buySpl.mint,
    sellAmountRaw,
    sellIsNativeSol,
    buyIsNativeSol,
  });

  if (quote.fetchedAt !== undefined && (prepared.stripped.tipCount ||
      prepared.stripped.computeBudgetCount !== swapInstructions.computeBudgetInstructions?.length)) {
    throw new SwapRefusalError({ code: "UNSAFE_INSTRUCTIONS", message: "Unexpected swap instruction.", reason: "stripped" });
  }

  // 4. Verify allow-listed DEX programs appear in the swap instruction accounts and no failed DEX program is present.
  const dexProgramIds = assertSwapInstructionProgramsAllowed(
    prepared.swapInstruction.keys.map((k) => k.pubkey),
    routeLabels,
    policy,
  );

  // 5. Self-decode the built swap instruction and assert it matches every frozen quote field.
  const decodeContext = buildDecodeContext(request.env.vault, sellSpl, buySpl);
  const decoded = decodeSwapDetails(prepared.swapInstruction, decodeContext);
  if (!decoded) {
    throw new SwapRefusalError({
      code: "DECODE_MISMATCH",
      message: "Built Jupiter swap instruction failed fail-closed swap decoding",
      reason: "decodeReturnedNull",
    });
  }
  if (
    decoded.user !== request.env.vault ||
    decoded.sourceMint !== sellSpl.mint ||
    decoded.destMint !== buySpl.mint ||
    decoded.inAmountRaw !== request.sellAmount ||
    decoded.quotedOutAmountRaw !== quote.outAmount ||
    decoded.minBuyAmountRaw !== frozenMinOutRaw.toString() ||
    decoded.slippageBps !== request.maxSlippageBps
  ) {
    throw new SwapRefusalError({
      code: "DECODE_MISMATCH",
      message: "Decoded swap instruction parameters disagree with the requested quote",
      reason: "decodedParametersDisagree",
    });
  }
  // Cross-check the binary instruction's encoded DEX variants against the G-S1 allow-list.
  assertDecodedVenuesAllowed(decoded.venues, routeLabels, policy);

  const checked = verifyVaultSwap({
    instructions: prepared.instructions, vault: request.env.vault, context: decodeContext, policy, quote,
    direct: request.onlyDirectRoutes || input.attempt === "direct-fallback",
  });
  if (checked.sellNative !== sellIsNativeSol || checked.buyNative !== buyIsNativeSol) {
    throw new SwapRefusalError({ code: "UNSAFE_INSTRUCTIONS", message: "Unexpected native SOL conversion.", reason: "wrap" });
  }

  // Preserve requested native "SOL" AssetRef on the plan action when wrap/unwrap was verified.
  const planAction = {
    ...decoded.action,
    sell: request.sell,
    buy: request.buy,
  };

  const plan: InnerPlan = InnerPlanSchema.parse({
    vaultIndex: request.env.vaultIndex,
    instructions: prepared.instructions,
    lookupTables: prepared.lookupTables,
    ephemeralSigners: 0,
    actions: [planAction],
    ...(request.memo !== undefined ? { memo: request.memo } : {}),
  });

  const attempt = input.attempt ?? (request.onlyDirectRoutes ? "direct" : "routed");
  const attempts =
    input.attempts ??
    [{ mode: request.onlyDirectRoutes ? "direct" : "routed", ok: true, routeLabels }];

  return {
    plan,
    attempt,
    attempts,
    quote,
    swapInstructions,
    decoded,
    stripped: prepared.stripped,
    dexLabels: routeLabels,
    dexProgramIds,
    quotedOutRaw: quote.outAmount,
    frozenMinOutRaw: frozenMinOutRaw.toString(),
    slippageBps: request.maxSlippageBps,
    recommendedHeapBytes: policy.recommendedHeapBytes,
    distinctAccounts: prepared.distinctAccounts,
    estimatedInnerBytes: prepared.estimatedInnerBytes,
  };
}

export interface SwapBuilderDeps {
  /** Parsed G-S1 gate policy, OR supply raw `gate` JSON from `proof/gates/s1.json`. */
  readonly policy?: SwapGatePolicy;
  /** Raw parsed JSON of `proof/gates/s1.json` (used when `policy` is omitted). */
  readonly gate?: unknown;
  /** Keyless Jupiter client (created automatically from `policy` if omitted). */
  readonly client?: JupiterSwapClient;
  /** Options forwarded when creating a default `JupiterSwapClient`. */
  readonly clientOptions?: JupiterClientOptions;
  /** Maximum allowed slippage bps. Default 500 (5%). */
  readonly maxAllowedSlippageBps?: number;
}

function resolveDeps(deps: SwapBuilderDeps): {
  policy: SwapGatePolicy;
  client: JupiterSwapClient;
  maxAllowedSlippageBps: number;
} {
  const policy = deps.policy ?? parseSwapGate(deps.gate);
  const client = deps.client ?? createJupiterClient({ ...deps.clientOptions, policy });
  const maxAllowedSlippageBps = deps.maxAllowedSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS;
  return { policy, client, maxAllowedSlippageBps };
}

function attachAttempts(refusal: SwapRefusal, attempts: readonly SwapAttemptSummary[]): SwapRefusal {
  switch (refusal.code) {
    case "DEX_NOT_ALLOWED":
    case "MIN_BUY_NOT_MET":
    case "ROUTE_UNAVAILABLE":
    case "UNSAFE_INSTRUCTIONS":
    case "MESSAGE_TOO_LARGE":
    case "DECODE_MISMATCH":
    case "API_ERROR":
      return { ...refusal, attempts };
    default:
      return refusal;
  }
}

/**
 * Queries the pinned Jupiter Swap V2 build endpoint for a vault swap route and builds a verified Squads `InnerPlan`:
 * 1. Tries a standard (routed) quote first (unless `request.onlyDirectRoutes` is true).
 * 2. Enforces the G-S1 DEX allow-list for the quote, program accounts and instruction bytes.
 * 3. If the first try fails with a retryable route refusal (disallowed DEX, oversize, no route, etc.),
 *    retries once with `onlyDirectRoutes=true` (direct routes as the second try).
 * 4. If both tries fail, throws a typed `SwapRefusalError` preserving `DEX_NOT_ALLOWED` precedence.
 */
export async function buildSwapPlan(
  deps: SwapBuilderDeps,
  request: SwapBuildRequest,
): Promise<SwapPlanResult> {
  const { policy, client, maxAllowedSlippageBps } = resolveDeps(deps);
  const { sellSpl, buySpl, sellIsNativeSol, buyIsNativeSol } = validateRequest(
    request,
    maxAllowedSlippageBps,
  );

  const modes: ReadonlyArray<"routed" | "direct"> = request.onlyDirectRoutes
    ? ["direct"]
    : ["routed", "direct"];
  const attempts: SwapAttemptSummary[] = [];
  const refusals: SwapRefusal[] = [];

  for (let i = 0; i < modes.length; i++) {
    const mode = modes[i]!;
    const onlyDirectRoutes = mode === "direct";
    let routeLabels: readonly string[] | undefined;

    try {
      const directLabels = policy.allowedDexes.filter(d => d.routes.includes("direct")).map(d => d.label);
      const dexes = onlyDirectRoutes && directLabels.length ? directLabels : [...policy.allowedLabels];
      const { quote, swapInstructions } = await client.build({
        inputMint: sellSpl.mint,
        outputMint: buySpl.mint,
        amount: request.sellAmount,
        slippageBps: request.maxSlippageBps,
        taker: request.env.vault,
        wrapAndUnwrapSol: sellIsNativeSol || buyIsNativeSol,
        onlyDirectRoutes,
        maxAccounts: request.maxAccounts ?? DEFAULT_MAX_ACCOUNTS,
        ...(request.constrainQuoteToAllowList !== false ? { dexes } : {}),
      });
      routeLabels = assertRouteAllowed(quote, policy).routeLabels;

      const attemptLabel: SwapPlanResult["attempt"] =
        i === 0 ? (onlyDirectRoutes ? "direct" : "routed") : "direct-fallback";
      return buildSwapPlanFromQuote({
        policy,
        request,
        quote,
        swapInstructions,
        attempt: attemptLabel,
        attempts: [...attempts, { mode, ok: true, routeLabels }],
        maxAllowedSlippageBps,
      });
    } catch (error) {
      if (!isSwapRefusalError(error)) throw error;
      const refusal = error.refusal;
      attempts.push({
        mode,
        ok: false,
        ...(refusal.code === "DEX_NOT_ALLOWED"
          ? { routeLabels: refusal.routeLabels }
          : routeLabels
            ? { routeLabels }
            : {}),
        refusalCode: refusal.code,
        detail: refusal.message,
      });
      refusals.push(refusal);
      if (i + 1 < modes.length && RETRYABLE_FIRST_TRY_CODES.has(refusal.code)) {
        continue;
      }
      break;
    }
  }

  // Prefer DEX_NOT_ALLOWED if either try encountered a disallowed DEX so allow-list refusals are never masked.
  const dexRefusal = refusals.find((r) => r.code === "DEX_NOT_ALLOWED");
  const primary = dexRefusal ?? refusals.at(-1) ?? {
    code: "ROUTE_UNAVAILABLE" as const,
    message: "No swap route available",
  };
  throw new SwapRefusalError(attachAttempts(primary, attempts));
}

/**
 * Creates a `SwapPlanner`-compatible function returning an `InnerPlan`, ready for `@opensquadron/agent`.
 */
export function createSwapPlanner(
  deps: SwapBuilderDeps,
): (request: SwapBuildRequest) => Promise<InnerPlan> {
  const resolved = resolveDeps(deps);
  return async (request: SwapBuildRequest): Promise<InnerPlan> => {
    const result = await buildSwapPlan(resolved, request);
    return result.plan;
  };
}
