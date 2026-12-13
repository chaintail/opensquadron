import { randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { buildEnv, USDC_MINT } from "@opensquadron/agent";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_IDS, U64Schema } from "@opensquadron/contracts";
import type { Address, AssetRef, BuildEnv, DecodedAction, Exact, Finding, RpcClient, SquadronSnapshot } from "@opensquadron/contracts";
import { DraftRequestSchema, draftPath, worstVerdict } from "@opensquadron/contracts/agentic";
import type { DraftCard, DraftRequest, DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { keylessAsset, WRAPPED_SOL_MINT } from "@opensquadron/market";
import { checkMarket } from "@opensquadron/intel";
import type { PriceReading } from "@opensquadron/intel";
import { HostToolRefusal } from "@opensquadron/mcp";
import type { ToolContext } from "@opensquadron/mcp";
import { compare, divide, fromRaw, toRaw } from "@opensquadron/risk";
import { associatedTokenAddress } from "@opensquadron/solana";
import { DEFAULT_MAX_SLIPPAGE_BPS, DEFAULT_SLIPPAGE_BPS } from "@opensquadron/swap";
import type { SwapBuildRequest, SwapPlanResult } from "@opensquadron/swap";
import { vaultPda } from "@opensquadron/txcheck";
import { buildClose, buildOpen } from "@opensquadron/venue-jupiter";
import { perpReferenceKey } from "../routes/intel/index.ts";
import type { IntelMarket } from "../routes/intel/index.ts";
import { currentQuote } from "./mcpHedge.ts";
import type { HedgeQuotes } from "./mcpHedge.ts";
import { beforeRead, memberSnapshot, positionsFor, requireCurrent } from "./mcpRead.ts";
import type { SquadronReader } from "./mcpRead.ts";

export interface DraftReader extends SquadronReader, HedgeQuotes {
  rpc: RpcClient;
  market: IntelMarket;
  quoteSwap(input: SwapBuildRequest): Promise<Pick<SwapPlanResult, "plan" | "quote">>;
}

const FIVE_MINUTES = 300_000;
function invalid(): never { throw new HostToolRefusal("invalidDraft"); }

// The protocol also serves other hosts. A wallet link from this host must fit
// the web composer without rounding slippage or editing the requester's text.
function walletRequest(input: DraftRequest): DraftRequest {
  const parsed = DraftRequestSchema.safeParse(input);
  if (!parsed.success) return invalid();
  const request = parsed.data;
  if (request.tool === "draft_swap" &&
      (request.args.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS) > Math.min(200, DEFAULT_MAX_SLIPPAGE_BPS)) {
    throw new HostToolRefusal("unsupportedSwapSlippage");
  }
  if (request.tool === "draft_transfer") {
    const text = request.args.memo;
    if (text !== undefined && (text.length > 64 || text.trim() !== text ||
        /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(text) ||
        new TextDecoder().decode(new TextEncoder().encode(text)) !== text)) {
      throw new HostToolRefusal("unsupportedTransferMemo");
    }
  }
  return request;
}

function address(key: Address) {
  try { if (new PublicKey(key).toBase58() === key) return key; }
  catch { /* refuse noncanonical or truncated addresses */ }
  return invalid();
}

/** Never round a user's request to a different amount. */
function rawAmount(amount: Exact, decimals: number) {
  if (amount.length > 80) return invalid();
  try {
    const raw = toRaw(amount, decimals, "floor");
    if (raw !== "0" && compare(fromRaw(raw, decimals), amount) === 0) return raw;
  } catch { /* above u64 or negative */ }
  return invalid();
}

async function token(reader: DraftReader, state: SquadronSnapshot, mint: Address | "SOL"):
Promise<{ asset: AssetRef; program?: Address; extensions?: boolean }> {
  if (mint === "SOL") return { asset: { mint, symbol: "SOL", decimals: 9 } };
  const { read, accounts } = await reader.rpc.readVerified([address(mint)], { minContextSlot: state.slot });
  const info = accounts[0];
  if (!read.match || read.endpoints[0] === read.endpoints[1] || !info || info.address !== mint || info.slot < state.slot
    || info.executable || !TOKEN_PROGRAM_IDS.some(id => id === info.owner)) return invalid();
  const bytes = Buffer.from(info.dataB64, "base64");
  const extensions = bytes.length !== 82;
  if (bytes[45] !== 1 || (extensions && (info.owner !== TOKEN_2022_PROGRAM_ID || bytes[165] !== 1))) return invalid();
  const symbol = mint === WRAPPED_SOL_MINT ? "WSOL" : keylessAsset(mint)?.symbol;
  return { asset: { mint, decimals: bytes[44]!, ...(symbol && { symbol }) }, program: info.owner, extensions };
}

/** Read only the requested balance. An unrelated token with no USD price cannot block a transfer. */
async function holding(reader: DraftReader, state: SquadronSnapshot, vault: Address, mint: Address, amount: Exact) {
  const { asset, program, extensions } = await token(reader, state, mint);
  const raw = rawAmount(amount, asset.decimals);
  const opts = { minContextSlot: state.slot };
  const balances = mint === "SOL" ? [await reader.rpc.getSolBalance(vault, opts)]
    : (await reader.rpc.getTokenBalances(vault, opts))
        .filter(b => b.mint === mint && b.owner === vault && b.tokenProgram === program && b.account === associatedTokenAddress(vault, mint, program))
        .map(b => b.amount);
  for (const balance of balances) {
    requireCurrent(balance, reader.now());
    if (balance.slot === undefined || balance.slot < state.slot) throw new HostToolRefusal("stale");
  }
  if (!balances.some(b => BigInt(U64Schema.parse(b.value)) >= BigInt(raw))) return invalid();
  return { asset, raw, extensions };
}

function review(check: string, title: string, inputs: Record<string, string> = {}): Finding {
  return { check, title, verdict: "review", inputs, sources: [] };
}

async function swapPreview(reader: DraftReader, state: SquadronSnapshot, env: BuildEnv,
  input: Extract<DraftRequest, { tool: "draft_swap" }>["args"], findings: Finding[], context: ToolContext) {
  if (input.sellMint === input.buyMint) return invalid();
  const [sell, buy] = await Promise.all([
    holding(reader, state, env.vault, input.sellMint, input.sellAmount), token(reader, state, input.buyMint),
  ]);
  if (sell.extensions || buy.extensions) return invalid();
  const maxSlippageBps = input.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
  beforeRead(context, state.multisig);
  const result = await reader.quoteSwap({
    env, sell: sell.asset, buy: buy.asset, sellAmount: sell.raw, maxSlippageBps,
  }).catch(() => undefined);
  const action = result?.plan.actions[0];
  const slot = result?.quote.contextSlot;
  if (!result || !Number.isSafeInteger(slot) || slot! < state.slot || result.plan.vaultIndex !== env.vaultIndex
    || result.plan.actions.length !== 1 || action?.kind !== "swap" || action.sell.mint !== input.sellMint
    || action.buy.mint !== input.buyMint || compare(action.sellAmount, input.sellAmount) !== 0
    || compare(action.minBuyAmount, "0") <= 0 || result.quote.slippageBps !== maxSlippageBps) {
    findings.push(review("swap.quote", `Get a fresh quote in the app for ${input.sellAmount} ${input.sellMint} to ${input.buyMint}.`,
      { maxSlippageBps: String(maxSlippageBps) }));
    return [];
  }
  findings.push(review("swap.quote", "Check the new route and minimum received before signing.", { maxSlippageBps: String(maxSlippageBps) }));
  return [action];
}

async function perpPreview(reader: DraftReader, state: SquadronSnapshot, env: BuildEnv,
  input: DraftPerpOrderInput, findings: Finding[], context: ToolContext): Promise<DecodedAction[]> {
  if (input.venue && input.venue !== "jupiter") throw new HostToolRefusal("unsupportedVenue");
  rawAmount(input.notionalUsd, 6);
  if (input.collateralUsd !== undefined) rawAmount(input.collateralUsd, 6);
  const slip = input.maxSlippageBps;
  if ((slip ?? 0) > DEFAULT_MAX_SLIPPAGE_BPS || (input.op === "close" && input.collateralUsd !== undefined)) return invalid();
  const { notionalUsd, symbol, side, op, collateralUsd } = input;
  const terms = `${op === "open" ? "Open" : "Close"} a ${notionalUsd} USD ${symbol} ${side} on Jupiter.`;
  const deferred = () => {
    findings.push(review("perp.quote", terms + " Check pricing and collateral in the app.", {
      ...(collateralUsd && { collateralUsd }), ...(slip !== undefined && { maxSlippageBps: String(slip) }),
    }));
    return [];
  };
  const ctx = { rpc: reader.rpc, now: reader.now() };
  let action: DecodedAction | undefined;
  if (op === "open") {
    if (!collateralUsd || slip === undefined) return deferred();
    if (side === "short") await holding(reader, state, env.vault, USDC_MINT, collateralUsd);
    beforeRead(context, state.multisig);
    const quote = await currentQuote(reader, { symbol, side, notionalUsd, collateralUsd, maxSlippageBps: slip });
    const plan = await buildOpen(ctx, quote, env);
    action = plan.actions[0];
    if (action?.kind !== "perp.open" || !action.sizeUsd || compare(action.sizeUsd, notionalUsd) !== 0) {
      throw new HostToolRefusal("unavailableQuote");
    }
    findings.push(review("perp.estimate", "Opening fee and liquidation price are estimates.", {
      feeUsd: quote.feeUsd, liquidationPrice: quote.liquidationPrice, expectedPrice: quote.expectedPrice,
    }));
  } else {
    const legs = (await positionsFor(reader, state)).filter(p =>
      p.owner === env.vault && p.symbol === symbol && p.side === side && p.venue === "jupiter");
    const leg = legs[0];
    if (legs.length !== 1 || !leg || leg.pending?.state === "pending" || leg.pending?.state === "refundPending"
      || compare(leg.notionalUsd, notionalUsd) < 0) return invalid();
    if (slip === undefined) return deferred();
    const fraction = divide(notionalUsd, leg.notionalUsd, { places: 24, rounding: "ceil" });
    const plan = await buildClose(ctx, leg, fraction, slip, env);
    action = plan.actions[0];
    if (action?.kind !== "perp.close" || compare(action.sizeUsd ?? leg.notionalUsd, notionalUsd) !== 0) {
      throw new HostToolRefusal("stale");
    }
  }
  if (action.market !== symbol || action.side !== side || action.venue !== "jupiter") throw new HostToolRefusal("incomplete");
  findings.push(review("perp.keeper", terms + " A keeper must fill the request after execution."));
  return [action];
}

async function checkPrices(reader: DraftReader, action: DecodedAction, toleranceBps?: number): Promise<Finding[]> {
  if (action.kind !== "swap" && action.kind !== "perp.open" && action.kind !== "perp.close") return [];
  const sold = action.kind === "swap" ? action.sell.mint : undefined;
  const reference = action.kind === "swap" ? undefined : perpReferenceKey(action.market);
  const keys = action.kind === "swap" ? [action.sell.mint, action.buy.mint] : reference ? [reference] : [];
  const [prices, pools] = await Promise.all([
    reader.market.prices(keys).catch((): Record<string, PriceReading> => ({})),
    sold ? reader.market.pools(sold === "SOL" ? WRAPPED_SOL_MINT : sold).catch(() => []) : [],
  ]);
  const perpReferences: Record<string, PriceReading> = {};
  if (action.kind !== "swap" && reference && prices[reference]) perpReferences[action.market] = prices[reference];
  return checkMarket({ actions: [action], prices, perpReferences, pools, toleranceBps, maxAgeMs: 60_000, now: reader.now() })
    .map(f => ({ ...f, sources: f.sources.map(({ endpoint: _endpoint, ...source }) => source) }));
}

export async function prepareDraft(reader: DraftReader, input: DraftRequest, context: ToolContext): Promise<DraftCard> {
  const request = walletRequest(input);
  const multisig = request.args.multisig;
  const observedAt = reader.now();
  const state = await memberSnapshot(reader, multisig, context);
  const vaultIndex = request.args.vaultIndex ?? 0;
  if (state.vaults.find(v => v.index === vaultIndex)?.address !== vaultPda(multisig, vaultIndex)) return invalid();
  const env = buildEnv(state, vaultIndex);
  const findings = [review("wallet.review", "Review this request in OpenSquadron. Your wallet must confirm a new proposal.")];
  let actions: DecodedAction[];
  if (request.tool === "draft_transfer") {
    const { mint, to, amount, memo } = request.args;
    if ([env.vault, multisig, mint, "11111111111111111111111111111111"].includes(address(to))) return invalid();
    const { asset } = await holding(reader, state, env.vault, mint, amount);
    actions = [{ kind: "transfer", asset, from: env.vault, to, amount }];
    if (memo !== undefined) actions.push({ kind: "memo", detail: memo });
    findings.push(review("transfer.recipient", "Verify the full recipient address and amount.", { to, mint, amount }));
  } else if (request.tool === "draft_swap") {
    actions = await swapPreview(reader, state, env, request.args, findings, context);
  } else {
    actions = await perpPreview(reader, state, env, request.args, findings, context);
  }
  if (request.tool !== "draft_transfer" && actions[0]) {
    const tolerance = request.args.maxSlippageBps ?? (request.tool === "draft_swap" ? DEFAULT_SLIPPAGE_BPS : undefined);
    findings.push(...await checkPrices(reader, actions[0], tolerance));
  }
  beforeRead(context, multisig);
  requireCurrent({ observedAt, stale: false }, reader.now());
  const expiresAt = observedAt + FIVE_MINUTES;
  // Fragments carry only a prefill. No signature, approval, provider payload or transaction bytes cross this boundary.
  return {
    kind: "draft", draftId: randomBytes(18).toString("base64url"), multisig, vaultIndex, request, actions, findings,
    verdict: worstVerdict(findings), submitWith: "wallet", observedAt, expiresAt,
    link: reader.appOrigin + draftPath(multisig, request) + "&expiresAt=" + expiresAt,
  };
}
