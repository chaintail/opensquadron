/** Resolve a displayed position by its full identity against fresh data from the signing
 * endpoints. A Phoenix trader account can own several markets. Never pick its first row. */
import type { Ctx, PerpPosition, Rpc } from "@opensquadron/contracts";
import { abs, compare, multiply, quantize, subtract } from "@opensquadron/risk";
import { createJupiterReader } from "@opensquadron/venue-jupiter";
import { marketsFromChain, positions as phoenixPositions } from "@opensquadron/venue-phoenix";
import { verifiedRpc } from "../../data/live/verified.ts";
import { CHANGED, MISMATCH, type Authority } from "../hedge/engine/guard.ts";
import { freshReading } from "./model.ts";
import { checkCloseSlippage, CLOSE_SLIPPAGE_BPS } from "./close.ts";

export const POSITION_CHANGED = "The position, collateral or price changed. Refresh positions and review again.";
export const blocked = (position: PerpPosition) => position.pending &&
  !["filled", "failed", "refunded"].includes(position.pending.state);

/** The position, market, collateral custody and builder must all agree with the pair that
 * verified the multisig. Listing data is never substituted for a two-provider read. */
export function verifiedContext(rpc: Rpc, authority: Authority, now: number, signal?: AbortSignal): Ctx {
  const source: Rpc = {
    ...rpc,
    async readVerified(keys, opts) {
      const minContextSlot = Math.max(opts?.minContextSlot ?? 0, authority.slot);
      const result = await rpc.readVerified(keys, { ...opts, minContextSlot });
      if (result.read.endpoints.some((e, i) => e !== authority.endpoints[i]) ||
          result.read.accounts.length !== keys.length ||
          result.read.accounts.some((item, i) => item.address !== keys[i] || item.slot < minContextSlot)) throw new Error(MISMATCH);
      return result;
    },
  };
  return { now, rpc: verifiedRpc(source, signal ?? new AbortController().signal) };
}

export async function currentPosition(ctx: Ctx, selected: PerpPosition, checked: Authority, maxSlippageBps = CLOSE_SLIPPAGE_BPS) {
  checkCloseSlippage(maxSlippageBps);
  if (blocked(selected) || selected.owner !== checked.vault) throw new Error(CHANGED);
  const read = selected.venue === "jupiter" ?
    async (source: Ctx, owner: string) => (await createJupiterReader().positionsWithEvidence(source, owner)).positions :
    selected.venue === "phoenix" ? phoenixPositions : null;
  if (!read) throw new Error("This venue does not support closing on this device.");
  const [positions, markets] = await Promise.all([
    read(ctx, checked.vault),
    selected.venue === "phoenix" ? marketsFromChain(ctx) : createJupiterReader().markets(ctx),
  ]);
  const market = markets.find(m => m.symbol === selected.symbol && m.venue === selected.venue);
  if (!market || !freshReading(market.mark, ctx.now)) throw new Error("The market price expired. Refresh positions before closing.");
  if (!market.active) throw new Error("This market is inactive. Refresh positions to recheck availability.");
  // The Jupiter position and builder both use the protocol's USD6 mark. The market's
  // oracle may contain more decimals. Compare in the same units even at zero slippage.
  const mark = selected.venue === "jupiter" ? quantize(market.mark.value, { places: 6, rounding: "floor" }) : market.mark.value;
  const rows = positions.filter(p =>
    p.venue === selected.venue && p.account === selected.account && p.owner === checked.vault &&
    p.symbol === selected.symbol && p.side === selected.side);
  const current = rows[0];
  if (rows.length !== 1 || !current || blocked(current) ||
      (selected.venue === "phoenix" && compare(current.sizeBase, selected.sizeBase) !== 0) ||
      compare(current.markPrice, "0") <= 0 ||
      compare(multiply(abs(subtract(mark, current.markPrice)), "10000"),
        multiply(current.markPrice, String(maxSlippageBps))) > 0 ||
      compare(current.sizeBase, "0") <= 0 || compare(current.notionalUsd, "0") <= 0) throw new Error(POSITION_CHANGED);
  return Object.freeze({ ...current });
}

export function checkPosition(review: PerpPosition, current: PerpPosition, limitPrice: string, maxSlippageBps = CLOSE_SLIPPAGE_BPS) {
  const priceChange = multiply(abs(subtract(current.markPrice, review.markPrice)), "10000");
  if (compare(review.sizeBase, current.sizeBase) || compare(review.collateralUsd, current.collateralUsd) ||
      compare(review.entryPrice, current.entryPrice) || review.collateralMint !== current.collateralMint ||
      (review.venue === "jupiter" && compare(review.notionalUsd, current.notionalUsd)) ||
      compare(priceChange, multiply(review.markPrice, String(maxSlippageBps))) > 0 ||
      (review.side === "short" ? compare(current.markPrice, limitPrice) > 0 : compare(current.markPrice, limitPrice) < 0)) {
    throw new Error(POSITION_CHANGED);
  }
}
