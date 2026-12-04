// G-X0: dump the Phoenix programs from mainnet ProgramData into cache/programs (read-only RPC, cached).
// Usage: npx tsx src/x0/dump.ts [--force]
import fs from "node:fs";
import path from "node:path";
import { PublicKey } from "@solana/web3.js";
// @ts-ignore harness module (plain ESM)
import { rpc } from "../rpc.mjs";
import { PHX } from "./addresses.ts";

const CACHE = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../cache");
const force = process.argv.includes("--force");
fs.mkdirSync(path.join(CACHE, "programs"), { recursive: true });
const metaPath = path.join(CACHE, "programs", "x0-phoenix-meta.json");
const meta: Record<string, unknown> = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};

for (const [name, id] of Object.entries({ eternal: PHX.eternal, ember: PHX.ember, hawkeye: PHX.hawkeye })) {
  const out = path.join(CACHE, "programs", `${id.toBase58()}.so`);
  if (fs.existsSync(out) && !force) { console.log(`${name} ${id.toBase58()} cached`); continue; }
  const acc = await rpc("getAccountInfo", [id.toBase58(), { encoding: "base64" }]);
  if (!acc.value) throw new Error(`${name}: program account missing`);
  const d = Buffer.from(acc.value.data[0], "base64");
  if (acc.value.owner !== "BPFLoaderUpgradeab1e11111111111111111111111") throw new Error(`${name}: owner ${acc.value.owner} not upgradeable loader`);
  const pd = new PublicKey(d.subarray(4, 36));
  const pda = await rpc("getAccountInfo", [pd.toBase58(), { encoding: "base64" }]);
  const pdd = Buffer.from(pda.value.data[0], "base64");
  const slot = pdd.readBigUInt64LE(4);
  const hasAuth = pdd[12] === 1;
  const authority = hasAuth ? new PublicKey(pdd.subarray(13, 45)).toBase58() : null;
  const elf = pdd.subarray(45);
  // trim trailing zero padding is not needed: the loader accepts the padded ELF
  fs.writeFileSync(out, elf);
  meta[name] = { program: id.toBase58(), programData: pd.toBase58(), deploySlot: Number(slot), upgradeAuthority: authority, elfBytes: elf.length, eFlags: elf.readUInt32LE(0x30), fetchedAtSlot: pda.context.slot };
  console.log(`${name} ${id.toBase58()} programdata ${pd.toBase58()} deploySlot ${slot} authority ${authority} elf ${elf.length} B e_flags 0x${elf.readUInt32LE(0x30).toString(16)}`);
}
fs.writeFileSync(metaPath, JSON.stringify(meta, null, 1));
