// Build the web entry point unchanged. Only development builds contain the local fixture chain.
// Both commands resolve Vite from the repository and never download a missing tool.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const vite = fileURLToPath(new URL("../../../node_modules/vite/bin/vite.js", import.meta.url));
const out = resolve(cwd, process.env.OUT ?? join(tmpdir(), "opensquadron-mobile", "dist"));
const serve = process.argv[2] === "preview";
if (serve && !existsSync(join(out, "index.html"))) throw new Error("Build the phone test bundle first.");
if (!serve && existsSync(out) && readdirSync(out).length) {
  throw new Error("Choose an empty OUT directory so this build cannot erase or reuse previous files.");
}
const args = serve
  ? ["preview", "--host", "localhost", "--port", process.env.PORT ?? "5224", "--strictPort"]
  : ["build", "--mode", "development"];
const run = spawnSync(process.execPath, [vite, ...args, "--outDir", out], {
  cwd,
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "development" },
});
process.exit(run.status ?? 1);
