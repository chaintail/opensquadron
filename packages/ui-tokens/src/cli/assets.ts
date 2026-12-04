/**
 * node packages/ui-tokens/src/cli/assets.ts            writes brand/** and the generated profile tables
 * node packages/ui-tokens/src/cli/assets.ts --check    writes nothing; exits 1 if any file differs
 *
 * PNGs compare by their decoded pixels, so a different zlib build cannot fail the check.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PACKAGE_ROOT, PROFILE_PATH, brandOutputs, profileText, readTokens, sameOutput } from "../outputs.ts";

const check = process.argv.includes("--check");
const tokens = readTokens();
const files = new Map<string, string | Buffer>();
for (const [rel, data] of brandOutputs(tokens)) files.set(`${PACKAGE_ROOT}${rel}`, data);
files.set(PROFILE_PATH, profileText(tokens, readFileSync(PROFILE_PATH, "utf8")));

let stale = 0;
for (const [file, data] of files) {
  if (existsSync(file) && sameOutput(data, readFileSync(file))) continue;
  if (check) {
    stale++;
    console.error(`differs ${file}`);
    continue;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  console.log(`wrote   ${file}`);
}
if (stale > 0) process.exit(1);
console.log(`${files.size} brand and profile files ${check ? "match tokens.json" : "up to date"}`);
