// Dump mainnet programs and accounts to cache/ (read-only RPC). Usage: node src/dump.mjs [programs|percolator|jupiter|all] [--force]
import fs from "node:fs";
import path from "node:path";
import { PublicKey } from "@solana/web3.js";
import { rpc } from "./rpc.mjs";
import { SQUADS, PERC, JUP, USDC } from "./addresses.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CACHE = path.join(ROOT, "cache");
fs.mkdirSync(path.join(CACHE, "programs"), { recursive: true });
fs.mkdirSync(path.join(CACHE, "snapshots"), { recursive: true });
const force = process.argv.includes("--force");
const which = process.argv[2] ?? "all";

async function dumpProgram(id) {
  const out = path.join(CACHE, "programs", `${id.toBase58()}.so`);
  if (fs.existsSync(out) && !force) return console.log(`program ${id.toBase58()} cached`);
  const acc = await rpc("getAccountInfo", [id.toBase58(), { encoding: "base64" }]);
  const d = Buffer.from(acc.value.data[0], "base64");
  const pd = new PublicKey(d.subarray(4, 36));
  const pda = await rpc("getAccountInfo", [pd.toBase58(), { encoding: "base64" }]);
  const pdd = Buffer.from(pda.value.data[0], "base64");
  const slot = pdd.readBigUInt64LE(4);
  // ProgramData header: u32 tag, u64 slot, Option<Pubkey> authority (1 + 32) = 45 bytes
  fs.writeFileSync(out, pdd.subarray(45));
  console.log(`program ${id.toBase58()} programdata ${pd.toBase58()} deploySlot ${slot} elf ${pdd.length - 45} B`);
}

// One getMultipleAccounts call = one consistent slot for the whole snapshot.
async function snapshot(name, keys) {
  const out = path.join(CACHE, "snapshots", `${name}.json`);
  if (fs.existsSync(out) && !force) return console.log(`snapshot ${name} cached`);
  const res = await rpc("getMultipleAccounts", [keys.map((k) => k.toBase58()), { encoding: "base64", commitment: "confirmed" }]);
  const slot = res.context.slot;
  let blockTime = null;
  for (let s = slot; s > slot - 20 && blockTime === null; s--) {
    try { blockTime = await rpc("getBlockTime", [s]); } catch { /* skipped slot */ }
  }
  const accounts = {};
  res.value.forEach((v, i) => {
    if (!v) { console.log(`  missing ${keys[i].toBase58()}`); return; }
    accounts[keys[i].toBase58()] = { owner: v.owner, lamports: v.lamports, executable: v.executable, data: v.data[0] };
  });
  fs.writeFileSync(out, JSON.stringify({ slot, blockTime, accounts }, null, 1));
  console.log(`snapshot ${name}: slot ${slot} blockTime ${blockTime} (${new Date(blockTime * 1000).toISOString()}) ${Object.keys(accounts).length}/${keys.length} accounts`);
}

if (which === "programs" || which === "all") {
  for (const id of [SQUADS.program, PERC.core, PERC.matcher, JUP.program]) await dumpProgram(id);
}
if (which === "percolator" || which === "all") {
  await snapshot("percolator", [
    SQUADS.programConfig, USDC, PERC.dex, PERC.dexVault, PERC.btcMarket, PERC.ethMarket, PERC.btcFeed, PERC.ethFeed,
    PERC.ammCtx, PERC.lpPortfolio,
  ]);
}
if (which === "jupiter" || which === "all") {
  await snapshot("jupiter", [SQUADS.programConfig, USDC, JUP.perpetuals, JUP.pool, JUP.custodySol, JUP.custodyUsdc, JUP.eventAuthority, JUP.idl]);
}
