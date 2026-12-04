// Print the fields of the Percolator snapshot that decide whether a trade can pass (offsets from percolator-cli constants.ts).
import fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { PERC } from "./addresses.mjs";

const snap = JSON.parse(fs.readFileSync(new URL("../cache/snapshots/percolator.json", import.meta.url)));
const get = (k) => Buffer.from(snap.accounts[k.toBase58()].data, "base64");
console.log("snapshot slot", snap.slot, "blockTime", snap.blockTime);

for (const [name, m] of [["BTC", PERC.btcMarket], ["ETH", PERC.ethMarket]]) {
  const b = get(m);
  console.log(name, "status", b.readUInt8(4), "marketId", b.readBigUInt64LE(8), "mark", Number(b.readBigUInt64LE(112)) / 1e6,
    "lastOracleSlot", b.readBigUInt64LE(120), "age", snap.slot - Number(b.readBigUInt64LE(120)), "maxStaleness", b.readBigUInt64LE(144),
    "oiL", b.readBigUInt64LE(256), "oiS", b.readBigUInt64LE(264), "minMm", b.readBigUInt64LE(344));
}
for (const [name, f] of [["BTC feed", PERC.btcFeed], ["ETH feed", PERC.ethFeed]]) {
  const b = get(f);
  const vl = b.readUInt8(40); // VerificationLevel: 0 = Partial{u8}, 1 = Full
  const o = 40 + (vl === 0 ? 2 : 1);
  const price = b.readBigInt64LE(o + 32), conf = b.readBigUInt64LE(o + 40), expo = b.readInt32LE(o + 48), pt = b.readBigInt64LE(o + 52);
  console.log(name, "owner", snap.accounts[f.toBase58()].owner, "verif", vl, "price", Number(price) * 10 ** expo, "conf", conf, "publishTime", pt, "ageSec", snap.blockTime - Number(pt));
}
const lp = get(PERC.lpPortfolio);
console.log("LP legCount", lp.readUInt32LE(4), "owner", new PublicKey(lp.subarray(56, 88)).toBase58(), "capital", Number(lp.readBigUInt64LE(88)) / 1e6,
  "matcherCtx", new PublicKey(lp.subarray(112, 144)).toBase58());
for (let i = 0; i < 8; i++) {
  const o = 144 + 104 * i;
  if (o + 104 > lp.length || lp.readUInt8(o) === 0) continue;
  console.log(` leg${i} side ${lp.readUInt8(o + 1)} market ${new PublicKey(lp.subarray(o + 16, o + 48)).toBase58()} rawBasis ${lp.readBigInt64LE(o + 48)} lastRefresh ${lp.readBigUInt64LE(o + 88)}`);
}
const dex = get(PERC.dex);
console.log("dex vaultPda", new PublicKey(dex.subarray(72, 104)).toBase58(), "expected", PERC.dexVault.toBase58(), "createFee", dex.readBigUInt64LE(152));
