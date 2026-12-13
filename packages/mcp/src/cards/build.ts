/**
 * Builds `client.generated.js`: the card's browser script, made from the typed sources in `client/`.
 *
 *   node --disable-warning=ExperimentalWarning packages/mcp/src/cards/build.ts          write the file
 *   node --disable-warning=ExperimentalWarning packages/mcp/src/cards/build.ts --check  exit 1 when it is out of date
 *
 * Bundle the typed client and shared exact payment helpers into one script.
 * The generated file is committed so serving a card requires no build tools.
 */
import { buildSync } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const GENERATED_PATH = fileURLToPath(new URL("./client.generated.js", import.meta.url));

export function buildClientSource(): string {
  const { outputFiles } = buildSync({
    absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
    entryPoints: ["client/app.ts"],
    platform: "browser", target: "es2022", format: "iife", charset: "utf8",
    bundle: true, write: false, legalComments: "none",
    minifySyntax: true, minifyWhitespace: true,
  });
  const source = outputFiles[0]?.text;
  if (!source || outputFiles.length !== 1) throw new Error("The card needs one self-contained script");
  if (/<\/script/i.test(source)) throw new Error("the client script holds a closing script tag");
  return source;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const next = buildClientSource();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(GENERATED_PATH, "utf8");
    } catch {
      current = "";
    }
    if (current !== next) {
      console.error("client.generated.js is out of date; run build.ts");
      process.exit(1);
    }
    console.log("client.generated.js is current");
  } else {
    writeFileSync(GENERATED_PATH, next);
    console.log(`wrote ${GENERATED_PATH} (${Buffer.byteLength(next)} bytes)`);
  }
}
