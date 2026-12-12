import { spawn } from "node:child_process";
import { checkDemo } from "./demo.mjs";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

// API, web and browser share only the isolated container's loopback.
const children = [];
let shutting = false;

async function stop(failed) {
  if (shutting) return;
  shutting = true;
  for (const p of children) if (p.pid && p.exitCode === null) {
    try { process.kill(-p.pid, "SIGTERM"); } catch {}
  }
  process.exitCode = failed ? 1 : 0;
}
process.once("SIGTERM", () => void stop(false));
process.once("SIGINT", () => void stop(false));

function ready(name, args, match, env) {
  const p = spawn("npm", args, { env: { ...process.env, ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "inherit"], detached: true });
  children.push(p);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(name + " startup timeout")), 45_000);
    p.on("error", reject);
    p.once("exit", () => {
      clearTimeout(timer);
      if (!shutting) { reject(Error(name + " stopped unexpectedly")); void stop(true); }
    });
    createInterface({ input: p.stdout }).on("line", line => {
      if (match.test(line)) { clearTimeout(timer); resolve(); }
    });
  });
}

try {
  await Promise.all([
    ready("server", ["-w", "@opensquadron/server", "start"], /server listening/, {
      HOST: "127.0.0.1", PORT: "4321", SIWS_ORIGIN: "http://127.0.0.1:5173", DATABASE_PATH: "/tmp/opensquadron.sqlite",
      RPC_URL: "http://127.0.0.1:4322",
    }),
    ready("web", ["-w", "@opensquadron/web", "run", "dev", "--", "--strictPort", "--host", "127.0.0.1", "--port", "5173"],
      /127\.0\.0\.1:5173/, {}),
  ]);
  const api = await fetch("http://127.0.0.1:4321/v1/health", { signal: AbortSignal.timeout(10_000) });
  assert.equal(api.status, 200);
  assert.ok(Array.isArray((await api.json()).providers));
  await checkDemo();
  await stop(false);
} catch (e) {
  console.error("FAIL boot", e.name, e.message);
  await stop(true);
}
