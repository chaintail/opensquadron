/**
 * Playwright configuration for the rehearsal approve browser check against the production web
 * build (`vite preview`, where `import.meta.env.DEV === false` so the live provider and live
 * signing engine run end-to-end).
 *
 * Modes (controlled by `OSQ_REHEARSAL_MODE`):
 * - `testkit` (default, offline): spins up `@opensquadron/testkit` LiteSVM over two independent
 *   loopback RPC servers (`127.0.0.1` and `localhost`) with ephemeral keys generated in memory.
 * - `mainnet` (scheduled CI): reads the rehearsal squadron from `proof/rig.json` and signs using
 *   the key supplied via `OSQ_REHEARSAL_VOTER_KEY` from a GitHub Actions secret.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
const VITE_BIN = fileURLToPath(new URL("../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = Number(process.env.OSQ_REHEARSAL_PORT ?? 5502);
const CHROME = process.env.CHROME ?? process.env.CHROME_PATH;
const OUT = process.env.E2E_REHEARSAL_OUTPUT_DIR ?? join(tmpdir(), "opensquadron-rehearsal-results");

export default defineConfig({
  testDir: ".",
  testMatch: /rehearsal-(?:approve|payment)\.spec\.ts$/,
  outputDir: OUT,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: {
      ...(CHROME ? { executablePath: CHROME } : {}),
      args: ["--no-sandbox"],
    },
  },
  projects: [
    {
      name: "rehearsal-desktop",
      use: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
    },
  ],
  webServer: {
    command: `"${process.execPath}" "${VITE_BIN}" preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    cwd: WEB_ROOT,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    stdout: "ignore",
    stderr: "pipe",
    timeout: 120_000,
  },
});
