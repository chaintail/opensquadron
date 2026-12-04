/**
 * Builds the /kit page into one self-contained HTML file: the token stylesheet with its fonts
 * inlined, the page styles and the bundled kit. Nothing is fetched at view time.
 *
 *   node packages/ui-web/kit/build.ts [outDir]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { kitPageCss } from "./Kit.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT = join(tmpdir(), "opensquadron-kit");

function tokensCss(): string {
  const file = fileURLToPath(import.meta.resolve("@opensquadron/ui-tokens/tokens.css"));
  const css = readFileSync(file, "utf8");
  return css.replace(/url\("\.\.\/fonts\/([A-Za-z0-9.-]+\.woff2)"\)/g, (_m, name: string) => {
    const data = readFileSync(resolve(dirname(file), "..", "fonts", name)).toString("base64");
    return `url("data:font/woff2;base64,${data}")`;
  });
}

/** Writes `<outDir>/kit/index.html` and returns its path. */
export async function buildKit(outDir = DEFAULT_OUT): Promise<string> {
  const out = await build({
    entryPoints: [join(HERE, "main.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "error",
  });
  const js = out.outputFiles[0]?.text ?? "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Kit</title>
<style>${tokensCss()}</style>
<style>${kitPageCss}</style>
</head>
<body>
<div id="root"></div>
<script>${js.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;
  const dir = join(outDir, "kit");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "index.html");
  writeFileSync(path, html);
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = await buildKit(process.argv[2] ? resolve(process.argv[2]) : DEFAULT_OUT);
  console.log(path);
}
