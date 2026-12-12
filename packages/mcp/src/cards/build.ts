/**
 * Builds `client.generated.js`: the card's browser script, made from the typed sources in `client/`.
 *
 *   node --disable-warning=ExperimentalWarning packages/mcp/src/cards/build.ts          write the file
 *   node --disable-warning=ExperimentalWarning packages/mcp/src/cards/build.ts --check  exit 1 when it is out of date
 *
 * The types are removed with Node's own type stripping, the `export` keywords and relative imports are dropped,
 * and the files are joined in one scope. The result is committed, so the server reads one plain file and never
 * strips types at run time; a test fails when it is stale.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

/** Order only matters for constants read at load; functions are hoisted. `app.ts` is last: it starts the card. */
export const CLIENT_FILES = ["exact", "time", "vnode", "glyphs", "words", "rules", "checks", "hold", "views", "bridge", "app"] as const;
export const GENERATED_PATH = fileURLToPath(new URL("./client.generated.js", import.meta.url));

const DECLARATION = /^(?:export\s+)?(?:async\s+)?(?:function\s*\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/;

/**
 * Drops comment lines and blank lines, leading indentation and the runs of spaces that type stripping leaves.
 * Safe for these sources: no template literal spans lines and no string holds a run of spaces (a test and the
 * browser run hold it).
 */
function compact(lines: readonly string[]): string {
  const out: string[] = [];
  let block = false;
  for (const raw of lines) {
    const t = raw.trim();
    if (block) {
      if (t.includes("*/")) block = false;
      continue;
    }
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) block = true;
      continue;
    }
    if (t === "" || t.startsWith("//")) continue;
    out.push(t.replace(/(?<=\S) {2,}(?=\S)/g, " "));
  }
  return out.join("\n");
}

export function buildClientSource(): string {
  const names = new Map<string, string>();
  const parts: string[] = [];
  for (const file of CLIENT_FILES) {
    const path = fileURLToPath(new URL(`./client/${file}.ts`, import.meta.url));
    const stripped = stripTypeScriptTypes(readFileSync(path, "utf8"), { mode: "strip" });
    // Top-level declarations start in column 0; the check runs before indentation is dropped.
    for (const line of stripped.split("\n")) {
      const m = DECLARATION.exec(line);
      if (!m?.[1]) continue;
      const clash = names.get(m[1]);
      if (clash) throw new Error(`${file}.ts declares ${m[1]}, already declared in ${clash}.ts`);
      names.set(m[1], file);
    }
    const body = compact(
      stripped
        .split("\n")
        .filter((line) => !/^import\s.*from\s+["'][^"']+["'];?\s*$/.test(line))
        .map((line) => line.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|class)\b)/, "")),
    );
    if (/^export\b/m.test(body)) throw new Error(`${file}.ts: an export form the builder does not handle`);
    if (/^import\b/m.test(body)) throw new Error(`${file}.ts: an import form the builder does not handle (one line, from "...")`);
    parts.push(`// ---- ${file}\n${body.trim()}`);
  }
  const source = `"use strict";\n${parts.join("\n\n")}\n`;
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
