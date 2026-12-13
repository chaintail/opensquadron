import { readVaults } from "./vaultReads.ts";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_IDS } from "@opensquadron/contracts";
import type { Address, AssetRef, Rpc, RpcHelpers, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { outdated } from "../market/prices.ts";
import { compare, valueBalance } from "@opensquadron/risk";
import { bytes } from "./verified.ts";
import { LiveDataError } from "./errors.ts";
import type { liveMarket } from "./market.ts";
import { verifiedSymbol } from "./tokens.ts";

export type LiveRpc = Rpc & Pick<RpcHelpers, "getTokenBalances">;

/** Token-account discovery is a projection; amount, owner, mint and decimals use verified bytes. */
export async function vaultBalances(
  snapshot: SquadronSnapshot, rpc: Rpc, discovery: LiveRpc, market: ReturnType<typeof liveMarket>, vaultIndex?: number,
  clock: () => number = Date.now, signal?: AbortSignal,
): Promise<ValuedBalance[]> {
  const vaults = snapshot.vaults.filter(v => vaultIndex === undefined || v.index === vaultIndex);
  if (!vaults.length) throw new LiveDataError("NOT_FOUND", "Vault not found");
  const groups = await readVaults(vaults, async vault => {
    const options = { minContextSlot: snapshot.slot };
    const [sol, tokens] = await Promise.all([rpc.getAccount(vault.address, options), discovery.getTokenBalances(vault.address, options)]);
    const accounts = await rpc.getAccounts(tokens.map(t => t.account), options);
    if (new Set(tokens.map(t => t.account)).size !== tokens.length) throw new LiveDataError("INVALID_DATA", "Duplicate token account");
    const rows: ValuedBalance[] = [{ holder: "vault", vaultIndex: vault.index, owner: vault.address,
      asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, amount: sol?.lamports ?? "0" }];
    const parsed = accounts.flatMap(info => {
      if (!info) return []; // Closed after discovery.
      if (!TOKEN_PROGRAM_IDS.includes(info.owner)) throw new LiveDataError("INVALID_DATA", "Invalid token account program");
      const data = bytes(info.dataB64);
      if (data.length < 165 || ![1, 2].includes(data[108]!)) throw new LiveDataError("INVALID_DATA", "Invalid token account state");
      const mint = new PublicKey(data.slice(0, 32)).toBase58();
      if (new PublicKey(data.slice(32, 64)).toBase58() !== vault.address) throw new LiveDataError("INVALID_DATA", "Token owner differs from vault");
      const amount = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(64, true).toString();
      return [{ mint, program: info.owner, amount }];
    });
    const mints = [...new Set(parsed.map(t => t.mint))];
    const infos = await rpc.getAccounts(mints, options);
    const assets = new Map<Address, AssetRef>();
    infos.forEach((info, index) => {
      const mint = mints[index]!;
      if (!info || parsed.some(t => t.mint === mint && t.program !== info.owner)) throw new LiveDataError("INVALID_DATA", "Mint owner differs from token program");
      const data = bytes(info.dataB64);
      if (data.length < 82 || data[45] !== 1) throw new LiveDataError("INVALID_DATA", "Mint is not initialized");
      const decimals = data[44]!;
      const symbol = verifiedSymbol(mint, decimals);
      assets.set(mint, symbol === undefined ? { mint, decimals } : { mint, symbol, decimals });
    });
    for (const token of parsed) rows.push({ holder: "vault", vaultIndex: vault.index, owner: vault.address, asset: assets.get(token.mint)!, amount: token.amount });
    return rows;
  }, signal);
  const rows = groups.flat();
  // Missing market data must not remove access to on-chain holdings. NAV still requires prices.
  const prices = await market.prices(rows.map(row => row.asset.mint)).catch(() => ({} as Awaited<ReturnType<typeof market.prices>>));
  const now = clock();
  return rows.map(row => {
    const price = prices[row.asset.mint];
    if (!price) return row;
    if (outdated(price, now) || compare(price.value, "0") <= 0) return { ...row, price: { ...price, stale: true } };
    return valueBalance({ ...row, price });
  });
}
