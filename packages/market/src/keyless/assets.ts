/**
 * The assets the keyless readers know without configuration: their Jupiter mint and their Pyth
 * sponsored price feed (feed id and the shard 0 price account on Solana mainnet).
 */
import type { Address } from "@opensquadron/contracts";

export interface KeylessAsset {
  readonly symbol: "SOL" | "USDC" | "BTC" | "ETH";
  /** The mint Jupiter prices; SOL is priced by its wrapped mint. */
  readonly mint: Address;
  /** Pyth feed id, 32 bytes as lowercase hex without a prefix. */
  readonly pythFeedId: string;
  /** The price account of that feed on chain (PriceUpdateV2, shard 0). */
  readonly pythAccount: Address;
}

export const WRAPPED_SOL_MINT: Address = "So11111111111111111111111111111111111111112";

export const KEYLESS_ASSETS: readonly KeylessAsset[] = [
  {
    symbol: "SOL",
    mint: WRAPPED_SOL_MINT,
    pythFeedId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    pythAccount: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
  },
  {
    symbol: "USDC",
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    pythFeedId: "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a",
    pythAccount: "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX",
  },
  {
    symbol: "BTC",
    mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
    pythFeedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    pythAccount: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
  },
  {
    symbol: "ETH",
    mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
    pythFeedId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    pythAccount: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
  },
];

/** Finds an asset by the key a caller passes: its symbol (any case) or its mint. */
export function keylessAsset(key: string): KeylessAsset | undefined {
  const upper = key.toUpperCase();
  return KEYLESS_ASSETS.find((a) => a.symbol === upper || a.mint === key);
}
