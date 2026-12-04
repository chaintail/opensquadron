// Read-only: live Percolator BTC/ETH market state vs. the OracleAmm paused/ramping gate. One getMultipleAccounts call.
// Gate logic (percolator-lean):
//   isRamping = (rampSlot != 0 && cur >= rampSlot && cur - rampSlot <= 150) || adlLong < 1e9 || adlShort < 1e9   Program.lean:2432-2437
//   isReducing = (takerBuys && ammSide == LONG && ammInv > 0) || (!takerBuys && ammSide == SHORT && ammInv > 0)  OracleAmmMatcher.lean:836-838
//   non-reducing fill requires ctx.paused == 0 && isRamping == 0                                                    OracleAmmMatcher.lean:947-949
// Closing a vault short = taker BUYS, so it passes the gate iff (AMM long with inventory) || (!paused && !ramping).
import fs from "node:fs";
import path from "node:path";
import { PublicKey } from "@solana/web3.js";
import { rpc } from "./rpc.mjs";
import { PERC } from "./addresses.mjs"; // ids used for the P0 run (from lean-mainnet-r4.json, commit e3e534d)

const ADL_ONE = 1_000_000_000n, RAMP_FRONT_COOLDOWN = 150n, SIDE_LONG = 1, SIDE_SHORT = 2;
const CLI = process.env.PERC_CLI_DIR ?? "/home/claude/code/opensquadron-research/percolator-cli";

// Newest round file in the percolator-cli clone (lean-mainnet-r<N>.json with the highest N).
const roundFile = fs.readdirSync(CLI).filter((f) => /^lean-mainnet-r\d+\.json$/.test(f))
  .sort((a, b) => +a.match(/\d+/)[0] - +b.match(/\d+/)[0]).pop();
const round = JSON.parse(fs.readFileSync(path.join(CLI, roundFile)));
const ids = {
  core: round.percolator, matcher: round.ammVault.matcherProgram, ctx: round.ammVault.ctx, lp: round.ammVault.lpPortfolio,
  btc: round.ammVault.markets.find((m) => m.symbol === "BTC").market, eth: round.ammVault.markets.find((m) => m.symbol === "ETH").market,
};
const cached = { core: PERC.core, matcher: PERC.matcher, ctx: PERC.ammCtx, lp: PERC.lpPortfolio, btc: PERC.btcMarket, eth: PERC.ethMarket };

const res = await rpc("getMultipleAccounts", [[ids.btc, ids.eth, ids.ctx, ids.lp], { encoding: "base64", commitment: "confirmed" }]);
const slot = BigInt(res.context.slot);
const [btc, eth, ctx, lp] = res.value.map((v) => (v ? { owner: v.owner, d: Buffer.from(v.data[0], "base64") } : null));
const paused = ctx.d[200]; // AmmOff.paused (OracleAmmMatcher.lean:79)

function market(m) {
  const d = m.d;
  const marketId = d.readBigUInt64LE(8), rampSlot = d.readBigUInt64LE(152), adlLong = d.readBigUInt64LE(288), adlShort = d.readBigUInt64LE(296);
  const ramping = (rampSlot !== 0n && slot >= rampSlot && slot - rampSlot <= RAMP_FRONT_COOLDOWN) || adlLong < ADL_ONE || adlShort < ADL_ONE;
  let side = 0, inv = 0n; // AMM leg found by marketId (findPflLegSlotLoop), rawBasis = inventory
  for (let i = 0; i < 14; i++) {
    const o = 144 + 104 * i;
    if (o + 104 > lp.d.length) break;
    if (lp.d[o] !== 0 && lp.d.readBigUInt64LE(o + 8) === marketId) { side = lp.d[o + 1]; inv = lp.d.readBigUInt64LE(o + 48); break; }
  }
  const signed = side === SIDE_LONG ? inv : side === SIDE_SHORT ? -inv : 0n;
  const reducingBuy = side === SIDE_LONG && inv > 0n;
  const closeOk = reducingBuy || (paused === 0 && !ramping);
  const fmt = (v) => `${v < 0n ? "-" : ""}${(v < 0n ? -v : v) / 1_000_000n}.${String((v < 0n ? -v : v) % 1_000_000n).padStart(6, "0")}`;
  return `adlShort=${adlShort} adlLong=${adlLong} ramping=${ramping ? "yes" : "no"} amm_inventory=${fmt(signed)} close_of_short_allowed=${closeOk ? "yes" : "no"}`;
}
const pre = (p, s) => s.split(" ").map((kv) => `${p}_${kv}`).join(" ");
console.log(`PERC_STATE slot=${slot} ${pre("btc", market(btc))} ${pre("eth", market(eth))} program=${ids.core} round=${roundFile}(round ${round.round}, commit ${round.commit})`);

// Redeploy check: round-file ids vs the P0 ids, plus live market owner vs the P0 core program.
const changed = Object.keys(ids).some((k) => ids[k] !== cached[k].toBase58()) || btc.owner !== PERC.core.toBase58() || eth.owner !== PERC.core.toBase58();
console.log(`IDS_CHANGED ${changed ? "yes" : "no"}`);
