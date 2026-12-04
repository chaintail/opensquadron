// Apache-2.0; extracted from percolator-cli dc6bdde. See NOTICE and upstream.json.
import { PublicKey } from "@solana/web3.js";

export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

export const MAX_LEGS = 8;

export const SEED = {
  DEX_VAULT: Buffer.from("dvlt"),   // [dvlt, dex]           → percolator
  LP_AUTH: Buffer.from("lpau"),     // [lpau, matcherCfg]    → matcher
  ORACLE_AUTH: Buffer.from("orac"), // [orac, adapterCfg]    → oracle_adapter
  REW_AUTH: Buffer.from("rewm"),    // [rewm, rewardCfg]     → reward_module
} as const;



export const IX = {
  InitDex: 0, UpdateCreateFee: 1, CreateMarket: 2, UpdateMarketAuth: 3, UpdateOracle: 4,
  InitPortfolio: 5, DepositCollateral: 6, WithdrawCollateral: 7, DepositInsurance: 8,
  WithdrawInsurance: 9, RefreshLeg: 10, Trade: 11, Liquidate: 12, ClearDeadLeg: 13,
  StartWindDown: 14, ForceClosePair: 15, ResolveMarket: 16, ClaimResolved: 17,
  TombstoneMarket: 18, CloseAccount: 19, SweepSurplus: 20, ClaimReward: 21, SetPortfolioMatcher: 22, TradeWithMatcher: 23, // Layout.lean IxOp
} as const;

/** 0 = open/increase, 1 = reduce, 4 = auto-netted buy/sell (reduce + hand-off + open + flip in one). With
 *  TradeWithMatcher use FLIP/NETTED for "just buy/sell qty": OPEN/CLOSE fail (invalidSide/legNotFound) whenever the
 *  LP's current inventory is on the wrong side. Modes 2/3 (position hand-off) are used internally by NETTED and are
 *  rejected by TradeWithMatcher (Program.lean:2236); bilateral `trade` passes its mode byte through unfiltered. */
export const TRADE_MODE = { OPEN: 0, CLOSE: 1, FLIP: 4, NETTED: 4 } as const; // fb67248: mode 4 = atomic position flip (tradeNettedCore)
