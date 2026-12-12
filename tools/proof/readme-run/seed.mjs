/** Copy only integrity-verified public lockfile tarballs into an empty npm content
 * cache. Never mount the user's npm cache, registry settings or auth tokens. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
const [lock, destination, provided] = process.argv.slice(2);
if (!lock || !destination) throw Error("Pass a lockfile and an empty cache directory.");
const cache = provided || join(homedir(), ".npm");
const { packages } = JSON.parse(await readFile(lock, "utf8"));
const seen = new Set();
let foreign = 0;
for (const item of Object.values(packages)) {
  if (!item.integrity || seen.has(item.integrity)) continue;
  if (!item.resolved?.startsWith("https://registry.npmjs.org/")) throw Error("Unexpected registry for a cached archive");
  const match = /^(sha(?:512|384|256|1))-([A-Za-z0-9+/]+=*)$/.exec(item.integrity);
  if (!match) throw Error("Unsupported lock integrity");
  const [, algorithm, expected] = match;
  const hex = Buffer.from(expected, "base64").toString("hex");
  const dir = join("_cacache", "content-v2", algorithm, hex.slice(0,2), hex.slice(2,4));
  const name = hex.slice(4);
  let bytes;
  try { bytes = await readFile(join(cache, dir, name)); }
  catch (error) {
    if (item.optional && error.code === "ENOENT" &&
      (item.os && !item.os.includes(process.platform) || item.cpu && !item.cpu.includes(process.arch) ||
       item.libc && !item.libc.includes("glibc"))) { foreign++; continue; }
    throw Error("The local cache is incomplete. Populate it with npm ci on the target platform first.");
  }
  if (createHash(algorithm).update(bytes).digest("base64") !== expected) throw Error("Archive integrity mismatch");
  await mkdir(join(destination, dir), { recursive: true });
  await writeFile(join(destination, dir, name), bytes, { flag: "wx" });
  seen.add(item.integrity);
}
console.log("PASS archives=" + seen.size + " optional-other-platform=" + foreign);
