import { PublicKey } from "@solana/web3.js";
import type { PerpQuote, Rpc, SquadronSnapshot } from "@opensquadron/contracts";
import { abs, add, calculateHedgeNotional, compare, fromRaw, multiply, subtract } from "@opensquadron/risk";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import { bytes, verified } from "../../../data/live/verified.ts";
import type { Authority } from "./guard.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BALANCE = "The vault holdings changed. Refresh and review the hedge ratio again.";
const FUNDS = "Vault 0 needs enough USDC in its associated token account for this collateral.";

/** Hosted amounts are estimates only. Check the SOL behind the ratio and, for Jupiter, the
 * USDC that will fund it. Phoenix verifies its own funding account and existing free margin. */
export async function verifyHoldings(rpc: Rpc, state: Authority, vaults: SquadronSnapshot["vaults"], heldSol: string, quote: PerpQuote, ratioPct?: number) {
  const addresses = vaults.map(v => vaultPda(state.multisig, v.index));
  if (new Set(addresses).size !== addresses.length || !addresses.includes(state.vault) ||
      addresses.some((address, i) => address !== vaults[i]!.address)) throw new Error(BALANCE);
  const collateral = associatedTokenAddress(state.vault, USDC, TOKEN_PROGRAM);
  const { accounts } = await verified(rpc, quote.venue === "jupiter" ? [...addresses, collateral] : addresses,
    { commitment: "confirmed", minContextSlot: state.slot });
  let total = 0n;
  for (const info of accounts.slice(0, addresses.length)) {
    if (!info) continue;
    if (info.executable || info.owner !== PublicKey.default.toBase58() || info.dataB64 !== "") throw new Error(BALANCE);
    total += BigInt(info.lamports);
  }
  if (compare(fromRaw(total.toString(), 9), heldSol)) throw new Error(BALANCE);
  if (ratioPct !== undefined) {
    if (!Number.isInteger(ratioPct) || ratioPct <= 0 || ratioPct > 100) throw new Error(BALANCE);
    // Allow the planner's half-lot rounding and its explicit price band. A manipulated display
    // spot price must never turn a 50% hedge into a larger request at the independent venue mark.
    const exact = calculateHedgeNotional(multiply(heldSol, quote.expectedPrice), String(ratioPct));
    const difference = abs(subtract(quote.request.notionalUsd, exact));
    const tolerance = add(multiply(exact, String(quote.request.maxSlippageBps)), multiply(quote.expectedPrice, "50"));
    if (compare(multiply(difference, "10000"), tolerance) > 0) {
      throw new Error("The venue price and the planned hedge ratio disagree. Refresh prices and review again.");
    }
  }
  if (quote.venue !== "jupiter") return;
  const account = accounts[addresses.length];
  if (!account || account.executable || account.owner !== TOKEN_PROGRAM) throw new Error(FUNDS);
  const raw = bytes(account.dataB64);
  const key = (at: number) => new PublicKey(raw.slice(at, at + 32)).toBase58();
  if (raw.length !== 165 || raw[108] !== 1 || key(0) !== USDC || key(32) !== state.vault ||
      compare(fromRaw(new DataView(raw.buffer).getBigUint64(64, true).toString(), 6), quote.request.collateralUsd) < 0) {
    throw new Error(FUNDS);
  }
}
