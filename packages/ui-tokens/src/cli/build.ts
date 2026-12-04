/**
 * npm -w @opensquadron/ui-tokens run build            writes out/tokens.css, out/Tokens.kt, out/Tokens.swift
 * npm -w @opensquadron/ui-tokens run build -- --check  writes nothing; exits 1 if any file differs
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PACKAGE_ROOT, readTokens, tokenOutputs } from "../outputs.ts";

const check = process.argv.includes("--check");
const outputs = tokenOutputs(readTokens());
const stale: string[] = [];
for (const [rel, text] of outputs) {
  const file = `${PACKAGE_ROOT}${rel}`;
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (current === text) {
    console.log(`unchanged ${rel}`);
    continue;
  }
  if (check) {
    stale.push(rel);
    console.error(`differs   ${rel}`);
    continue;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  console.log(`wrote     ${rel}`);
}
if (stale.length > 0) {
  console.error(`${stale.length} of ${outputs.size} outputs differ from tokens.json; run the build without --check`);
  process.exit(1);
}
console.log(`${outputs.size} outputs ${check ? "match tokens.json" : "written"}`);
