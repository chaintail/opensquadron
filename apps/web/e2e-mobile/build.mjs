/**
 * Builds the web app for the 390 px check: development mode, so the local chain and the fixture
 * data are inside the bundle. A release build holds neither (see AGENTS.md), so the check cannot
 * run on one. Output goes to $OUT (default /tmp/claude-1000/opensquadron-shots/WEB-24/dist).
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const out = process.env.OUT ?? "/tmp/claude-1000/opensquadron-shots/WEB-24/dist";
const cwd = fileURLToPath(new URL("..", import.meta.url));
const run = spawnSync("npx", ["vite", "build", "--mode", "development", "--outDir", out, "--emptyOutDir"], {
  cwd,
  stdio: "inherit",
  env: { ...process.env, NODE_ENV: "development" },
});
process.exit(run.status ?? 1);
