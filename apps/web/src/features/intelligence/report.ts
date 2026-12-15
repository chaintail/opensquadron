import { SolanaRpc } from "@opensquadron/solana";
import { add, compare, divide, fromRaw, multiply, quantize, subtract, sum } from "@opensquadron/risk";
import type { Reading } from "@opensquadron/contracts";
import { liveMarket } from "../../data/live/market.ts";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import { assetName, MAX_MINTS, outdated } from "../../data/market/prices.ts";

const rounding = "halfEven";
export function percent(value: string, total: string) {
  return divide(multiply(value, "100"), total, { places: 1, rounding });
}
export function dollars(value: string) {
  const [whole, fraction = ""] = quantize(value, { places: 2, rounding }).split(".");
  if (whole === "0" && !fraction && compare(value, "0") > 0) return "<$0.01";
  return "$" + BigInt(whole!).toLocaleString("en-US") + "." + fraction.padEnd(2, "0");
}
export function shock(total: string, value: string, drop: number) {
  const loss = multiply(value, divide(String(drop), "100", { places: 2, rounding }));
  return { loss, remaining: subtract(total, loss) };
}
export function marketFor(serverUrl: string, signal: AbortSignal) {
  return liveMarket({serverUrl}, signal);
}
export async function readReport(address: string, endpoint: string, serverUrl: string, signal: AbortSignal) {
  const rpc = new SolanaRpc([endpoint], { signal });
  const market = marketFor(serverUrl, signal);
  const [account, tokens] = await Promise.all([rpc.getAccount(address), rpc.getTokenBalances(address)]);
  const holdings = new Map<string, {amount: string; decimals: number}>();
  if (account && account.lamports !== "0" && account.owner === "11111111111111111111111111111111") {
    holdings.set("SOL", {amount: fromRaw(account.lamports, 9), decimals: 9});
  }
  const seen = new Set<string>();
  const groups = new Map<string, typeof tokens>();
  for (const token of tokens) {
    if (seen.has(token.account)) throw new Error("Duplicate token account");
    seen.add(token.account);
    if (token.amount.value === "0") continue;
    const group = groups.get(token.mint) ?? [];
    group.push(token);
    groups.set(token.mint, group);
  }
  const mints = [...groups.keys()];
  // Fetch decimals from mint accounts, never from price metadata.
  for (let i = 0; i < mints.length; i += 100) {
    const batch = mints.slice(i, i + 100);
    const infos = await rpc.getAccounts(batch);
    batch.forEach((mint, index) => {
      const info = infos[index];
      const group = groups.get(mint)!;
      if (!info || info.executable || info.address !== mint || group.some(t => t.tokenProgram !== info.owner)) throw new Error("Mint mismatch");
      const bytes = atob(info.dataB64);
      if (bytes.length < 82 || bytes.charCodeAt(45) !== 1) throw new Error("Invalid mint");
      const decimals = bytes.charCodeAt(44);
      holdings.set(mint, {decimals, amount: sum(group.map(t => fromRaw(t.amount.value, decimals)))});
    });
  }
  const prices = new Map<string, Reading<string>>();
  const keys = [...holdings.keys()];
  for (let i = 0; i < keys.length; i += MAX_MINTS) {
    const batch = keys.slice(i, i + MAX_MINTS);
    try {
      for (const [key, quote] of Object.entries(await market.prices(batch))) {
        if (batch.includes(key)) prices.set(key, quote);
      }
    } catch { signal.throwIfAborted(); }
  }
  const at = Date.now();
  const rows = [...holdings].map(([mint, {amount, decimals}]) => {
    const quote = prices.get(mint);
    const value = quote && !outdated(quote, at) && compare(quote.value,"0") > 0 ? multiply(amount, quote.value) : null;
    return {mint, amount, name: mint === "SOL" ? "SOL" : assetName({mint, decimals}), quote, value};
  }).sort((a,b) => compare(b.value ?? "0", a.value ?? "0"));
  const total = sum(rows.map(r => r.value ?? "0"));
  return {at, rows, total};
}
export async function largestPool(mint: string, serverUrl: string, signal: AbortSignal) {
  const key = mint === "SOL" ? WRAPPED_SOL_MINT : mint;
  const pools = await marketFor(serverUrl, signal).pools(key);
  const now = Date.now();
  const eligible = pools.flatMap(pool => {
    const other = pool.baseMint === key ? pool.quoteMint : pool.quoteMint === key ? pool.baseMint : null;
    const pair = other === VERIFIED_USDC_MINT ? "USDC" : other === WRAPPED_SOL_MINT ? "SOL" : null;
    if (!pair || other === key || compare(pool.reserveUsd, "0") <= 0 ||
        outdated({...pool, stale: false}, now)) return [];
    return [{...pool, pair}];
  });
  return eligible.sort((a, b) => compare(b.reserveUsd, a.reserveUsd))[0];
}
