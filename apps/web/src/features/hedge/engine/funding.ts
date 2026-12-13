/** Read-only projection. The live planner's finalized registration read also checks
 * Vault 0's actual collateral source. Never pass this snapshot to a proposal builder. */
import type { AccountInfo, Address, Exact, Rpc } from "@opensquadron/contracts";
import { fromRaw } from "@opensquadron/risk";
import { associatedTokenAddress, forgetSharedReads, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createPhoenixOnboarding, decodeSplTokenAccount, decodeTrader, phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { VERIFIED_USDC_MINT } from "../../../data/live/tokens.ts";
import { bytes, verified } from "../../../data/live/verified.ts";

type Source = { state: "missing" | "invalid" } | { state: "ready" | "frozen"; amount: Exact };
type Trader = { state: "missing" | "restricted" | "invalid" } |
  { state: "ready"; collateral: Exact; locked: Exact; positions: boolean };

export interface FundingRead {
  vault: Address;
  address: Address;
  observedAt: number;
  account: Source;
  trader: Trader;
}

function usdc(account: AccountInfo | null, vault: Address): Source {
  if (!account) return { state: "missing" };
  const invalid = { state: "invalid" } as const;
  if (account.executable || account.owner !== TOKEN_PROGRAM) return invalid;
  try {
    const token = decodeSplTokenAccount(account);
    if (token.mint !== VERIFIED_USDC_MINT || token.owner !== vault) return invalid;
    if (!token.initialized && bytes(account.dataB64)[108] !== 2) return invalid;
    return { state: token.initialized ? "ready" : "frozen", amount: fromRaw(token.amount.toString(), 6) };
  } catch {
    return invalid;
  }
}

/** Same identity and capability check as setup. Preserve the signed quote balance.
 * Phoenix counts locked deposits and collateral shared by existing positions here. */
async function traderDetails(rpc: Rpc, vault: Address, account: AccountInfo | null): Promise<Trader> {
  if (!account) return { state: "missing" };
  const address = phoenixTraderAddress(vault, 0, 0);
  const trader = decodeTrader(account);
  if (account.address !== address || account.executable || trader.key !== address ||
      trader.authority !== vault || trader.positionAuthority !== vault) throw new Error("Phoenix account differs from Vault 0.");
  const source = { ...rpc, getAccount: async (key: string) => key === address ? account : null };
  const ready = await createPhoenixOnboarding().confirm({ rpc: source, now: Date.now() }, vault);
  if (!ready) return { state: "restricted" };
  const value = trader.quoteLotCollateral;
  const collateral = (value < 0n ? "-" : "") + fromRaw((value < 0n ? -value : value).toString(), 6);
  return { state: "ready", collateral, locked: fromRaw(trader.lockedDepositQuoteLots.toString(), 6),
    positions: trader.positions.some(p => p.baseLotPosition !== 0n) };
}

export async function previewFunding(rpc: Rpc, vault: Address): Promise<FundingRead> {
  const observedAt = Date.now();
  const address = associatedTokenAddress(vault, VERIFIED_USDC_MINT, TOKEN_PROGRAM);
  const keys = [phoenixTraderAddress(vault, 0, 0), address];
  forgetSharedReads();
  const { accounts, read } = await verified(rpc, keys, { commitment: "finalized" });
  if (!read || read.accounts.length !== keys.length || read.accounts.some((r, i) =>
      r.address !== keys[i] || !Number.isSafeInteger(r.slot) || r.slot < 0)) throw new Error("Account evidence differs.");
  // A malformed account never establishes absence. A failed paired read stops both.
  const trader = await traderDetails(rpc, vault, accounts[0]!).catch(() => ({ state: "invalid" as const }));
  return { vault, address, observedAt, trader, account: usdc(accounts[1]!, vault) };
}
