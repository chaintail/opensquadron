import { U64Schema } from "@opensquadron/contracts";
import type { Address, BuildEnv, Rpc, SquadronSnapshot } from "@opensquadron/contracts";
import { EndpointMismatchError } from "@opensquadron/decode";
import { checkEndpointPair, forgetSharedReads } from "@opensquadron/solana";
import { SigningReadError, squadronSnapshot } from "@opensquadron/squads";
import {
  buildSwapPlan, createJupiterClient, isSwapRefusalError, minimumOutRaw, parseSwapGate, checkQuoteDrift,
} from "@opensquadron/swap";
import type { JupiterQuoteResponse, JupiterSwapClient, SwapAction, SwapPlanResult } from "@opensquadron/swap";
import { SigningNetworkError } from "../../app/cluster.ts";
import { sha256Hex, transactionPda, vaultPda } from "@opensquadron/txcheck";
import evidence from "../../../../../proof/gates/s1.json" with { type: "json" };
import { draftSlippageAllowed, QUOTE_LIFETIME, SLIPPAGES, spl } from "./model.ts";
import { siteCurrent, sameVenues } from "./siteGuard.ts";
import type { SiteBinding } from "./siteGuard.ts";
import type { SwapInput } from "./model.ts";

export class Stop extends Error {}
export const CHANGED = "The vault or proposal changed. Refresh the quote and review again.";
export const EXPIRED = "Quote expired. Refresh it before reviewing again.";
export const DIFFERENT = "This swap no longer matches the quote. Refresh it and review again.";
export const MISMATCH = "The two RPC endpoints disagree. Signing is blocked.";
export const UNSAFE = "The transaction does not match this swap. Signing is blocked.";

export function problem(error: unknown): string {
  if (error instanceof EndpointMismatchError || error instanceof SigningReadError) return MISMATCH;
  if (error instanceof Stop || error instanceof SigningNetworkError) return error.message;
  if (isSwapRefusalError(error)) {
    switch (error.code) {
      case "GATE_UNAVAILABLE": return "Verified swap routes are unavailable.";
      case "DEX_NOT_ALLOWED": return "This route uses an exchange that has not passed the vault checks.";
      case "ROUTE_UNAVAILABLE": return "No route for this pair. Try a different amount.";
      case "API_ERROR": return error.refusal.code === "API_ERROR" && error.refusal.status === 400
        ? "No quote for this pair, amount and slippage limit." : "Jupiter could not return a quote. Try again.";
      case "MESSAGE_TOO_LARGE": return "This route is too large for one proposal. Try a direct route.";
      case "MIN_BUY_NOT_MET":
      case "QUOTE_DRIFT_BELOW_MINIMUM":
      case "SIMULATION_OUTPUT_TOO_LOW": return "The new output is below the safety limit. Refresh the quote.";
      default: return UNSAFE;
    }
  }
  return "Could not verify this swap. Check the RPC connections and try again.";
}

export function quoteClient(signal?: AbortSignal) {
  const policy = parseSwapGate(evidence);
  return createJupiterClient({ policy, timeoutMs: 6_000, maxRetries: 2, signal });
}

export async function verified(rpc: Rpc, addresses: Address[], minContextSlot?: number) {
  forgetSharedReads();
  const { accounts, read } = await rpc.readVerified(addresses, { commitment: "confirmed", minContextSlot });
  if (!read.match || read.endpoints.length !== 2 || !checkEndpointPair(...read.endpoints).ok ||
      accounts.length !== addresses.length || read.accounts.length !== addresses.length ||
      addresses.some((address, i) => read.accounts[i]?.address !== address ||
        (accounts[i] !== null && (accounts[i]?.address !== address || accounts[i]?.slot !== read.accounts[i]?.slot)) ||
        !Number.isSafeInteger(read.accounts[i]?.slot) || read.accounts[i]!.slot < (minContextSlot ?? 0))) {
    throw new EndpointMismatchError();
  }
  for (const [i, info] of accounts.entries()) {
    const data = Buffer.from(info?.dataB64 ?? "", "base64");
    const tagged = new Uint8Array(data.length + 1);
    tagged[0] = info ? 1 : 0;
    tagged.set(data, 1);
    if (sha256Hex(tagged) !== read.accounts[i]!.dataHash) throw new EndpointMismatchError();
  }
  return { accounts, read, slot: Math.max(...read.accounts.map(a => a.slot)) };
}

export interface Quote {
  input: SwapInput;
  env: BuildEnv;
  snapshot: SquadronSnapshot;
  built: SwapPlanResult;
  action: SwapAction;
  started: number;
  site?: SiteBinding;
}

export function ensureFresh(quote: Pick<Quote, "started" | "site">, now = Date.now()) {
  if (quote.site && !siteCurrent(quote.site, now)) throw new Stop("This site request ended. Ask the site for a new request.");
  if (now < quote.started || now - quote.started >= QUOTE_LIFETIME) throw new Stop(EXPIRED);
}

// Jupiter reports the threshold rounded up. The instruction protects the rounded-down value.
// Never present the endpoint's extra atom as part of the on-chain minimum.
function checkQuote(q: JupiterQuoteResponse, input: SwapInput, slot: number) {
  if (q.inputMint !== spl(input.sell) || q.outputMint !== spl(input.buy) ||
      q.swapMode !== "ExactIn" || q.inAmount !== input.raw || q.slippageBps !== input.slippage ||
      q.platformFee != null || !U64Schema.safeParse(q.outAmount).success || !U64Schema.safeParse(q.otherAmountThreshold).success) {
    throw new Stop(DIFFERENT);
  }
  const floor = minimumOutRaw(q.outAmount, input.slippage);
  const delta = BigInt(q.otherAmountThreshold) - floor;
  if (floor <= 0n || delta < 0n || delta > 1n) throw new Stop(DIFFERENT);
  // V2 omits contextSlot. Never use its blockhash, expiry or lookup data as signing inputs.
  // Bound response age separately from the independently verified, monotonic RPC reads.
  if (q.fetchedAt !== undefined) {
    const age = Date.now() - q.fetchedAt;
    if (!Number.isSafeInteger(q.fetchedAt) || age < -5_000 || age >= QUOTE_LIFETIME) throw new Stop(EXPIRED);
    return;
  }
  // Historical quotes carry a slot instead.
  if (q.contextSlot === undefined || !Number.isSafeInteger(q.contextSlot) || Math.abs(slot - q.contextSlot) > 75) throw new Stop(EXPIRED);
}

function allowedSlippage(input: SwapInput, site = false) {
  if (input.draftSlippage === undefined) return SLIPPAGES.includes(input.slippage);
  return !site && input.slippage === input.draftSlippage && draftSlippageAllowed(input.slippage);
}

export async function loadQuote(rpc: Rpc, input: SwapInput, client: JupiterSwapClient, minSlot?: number): Promise<Quote> {
  if (!allowedSlippage(input) || spl(input.sell) === spl(input.buy)) throw new Stop(UNSAFE);
  const vault = vaultPda(input.multisig, input.vaultIndex);
  if (input.vault !== vault) throw new Stop(CHANGED);
  const sourceSlot = input.sellAccount?.slot ?? 0;
  if (!Number.isSafeInteger(sourceSlot) || sourceSlot < 0) throw new Stop(CHANGED);
  const { accounts, slot } = await verified(rpc, [input.multisig], Math.max(minSlot ?? 0, sourceSlot));
  if (!accounts[0]) throw new Stop("This squadron is unavailable.");
  const snapshot = squadronSnapshot(accounts[0], [], [input.vaultIndex]);
  const index = BigInt(snapshot.transactionIndex) + 1n;
  const env: BuildEnv = {
    multisig: input.multisig, vault, vaultIndex: input.vaultIndex,
    transactionIndex: index.toString(), transactionPda: transactionPda(input.multisig, index),
    ephemeralSigners: [], timeLockSec: snapshot.timeLockSec,
  };
  const started = Date.now();
  const built = await buildSwapPlan({ policy: parseSwapGate(evidence), client }, {
    env, sell: input.sell, buy: input.buy, sellAmount: input.raw, maxSlippageBps: input.slippage, minBuyAmount: "1",
  });
  ensureFresh({ started });
  checkQuote(built.quote, input, slot);
  if (input.sellAccount && (input.sell.mint === "SOL" || built.decoded.sourceAccount !== input.sellAccount.address)) {
    throw new Stop(CHANGED);
  }
  // Both lists are in first-hop order. OneIntro is the on-chain name of 1DEX.
  const venues = built.decoded.venues.map(v => v === "OneIntro" ? "1DEX" : v);
  if (venues.length !== built.dexLabels.length || venues.some((v, i) => v !== built.dexLabels[i])) throw new Stop(UNSAFE);
  const action = built.plan.actions[0];
  if (action?.kind !== "swap" || built.plan.actions.length !== 1) throw new Stop(UNSAFE);
  return { input, env, snapshot, built, action, started: Math.min(started, built.quote.fetchedAt ?? started) };
}

function routeKey(q: JupiterQuoteResponse) {
  return JSON.stringify(q.routePlan.map(({ swapInfo, percent, bps }) => [
    swapInfo.label, swapInfo.ammKey, swapInfo.inputMint, swapInfo.outputMint, percent, bps,
  ]));
}

// A reprice may change the quoted output. Every account role, route byte, amount,
// lookup table, wrap and close remains bound to the original transaction.
function routeInstructions(built: SwapPlanResult, pinnedTables: boolean) {
  const { variant } = built.decoded;
  const instructions = built.plan.instructions.map(ix => {
    if (ix.programId !== built.swapInstructions.swapInstruction?.programId) return ix;
    const bytes = Buffer.from(ix.dataB64, "base64");
    const start = variant.endsWith("_v2") ? 16 + Number(variant.startsWith("shared_")) : bytes.length - 11;
    bytes.fill(0, start, start + 8);
    return { ...ix, dataB64: bytes.toString("base64") };
  });
  return JSON.stringify([instructions, pinnedTables ? null : built.plan.lookupTables]);
}

export function verifyReprice(built: SwapPlanResult, fresh: SwapPlanResult, site = false) {
  const drift = checkQuoteDrift({
    frozenMinOutRaw: built.frozenMinOutRaw, originalQuotedOutRaw: built.quotedOutRaw, freshOutRaw: fresh.quotedOutRaw,
  });
  // A site's optimistic or pessimistic output may not move outside either
  // minimum. Its lookup tables are resolved and pinned by independent reads.
  if (!drift.ok || (site && BigInt(built.quotedOutRaw) < BigInt(fresh.frozenMinOutRaw)) ||
      routeKey(fresh.quote) !== routeKey(built.quote) ||
      routeInstructions(fresh, site) !== routeInstructions(built, site)) throw new Stop(DIFFERENT);
}

// A fresh build can assess the frozen route. It can never supply replacement instructions.
export async function checkDrift(quote: Quote, client: JupiterSwapClient, slot: number) {
  ensureFresh(quote);
  const { input, built, env } = quote;
  if (!allowedSlippage(input, !!quote.site) || built.quote.slippageBps !== input.slippage) throw new Stop(DIFFERENT);
  const source = quote.site ? sameVenues(client, quote.site) : client;
  const fresh = await buildSwapPlan({ client: source, policy: parseSwapGate(evidence) }, {
    env, sell: input.sell, buy: input.buy, sellAmount: input.raw, maxSlippageBps: input.slippage,
    onlyDirectRoutes: built.attempt !== "routed", minBuyAmount: "1",
  });
  checkQuote(fresh.quote, input, slot);
  verifyReprice(built, fresh, !!quote.site);
  ensureFresh(quote);
}
