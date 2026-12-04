// Read which of LiteSVM's known runtime features are active on mainnet (feature accounts, read-only RPC). Cached.
import fs from "node:fs";
import bs58 from "bs58";
import { FeatureSet } from "./svm.mjs";
import { rpc } from "./rpc.mjs";

const OUT = new URL("../cache/features.json", import.meta.url);
if (fs.existsSync(OUT) && !process.argv.includes("--force")) {
  console.log("features cached");
  process.exit(0);
}
const ids = FeatureSet.allEnabled().getActiveFeatures().map((b) => bs58.encode(b));
const status = {};
for (let i = 0; i < ids.length; i += 100) {
  const chunk = ids.slice(i, i + 100);
  const res = await rpc("getMultipleAccounts", [chunk, { encoding: "base64" }]);
  res.value.forEach((v, j) => {
    let slot = null;
    if (v) {
      const d = Buffer.from(v.data[0], "base64");
      if (d.length >= 9 && d[0] === 1) slot = Number(d.readBigUInt64LE(1));
    }
    status[chunk[j]] = slot;
  });
}
fs.writeFileSync(OUT, JSON.stringify(status, null, 1));
const inactive = Object.values(status).filter((s) => s === null).length;
console.log(`features: ${ids.length} known to LiteSVM, ${ids.length - inactive} active on mainnet, ${inactive} inactive`);
