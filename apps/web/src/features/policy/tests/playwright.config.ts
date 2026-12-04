/**
 * S23 acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 *
 *   npx playwright test -c apps/web/src/features/policy/tests/playwright.config.ts
 *
 * Starts the Vite dev server (development builds read the local data set) and opens the state
 * page tests/harness.html, which mounts the real shell and screen. Chrome is CHROME, by default
 * /usr/bin/google-chrome.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = Number(process.env.S23_PORT ?? 5324);

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: join(tmpdir(), "opensquadron-s23-results"),
  timeout: 60_000,
  fullyParallel: true,
  workers: 4,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    launchOptions: { executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] },
  },
  webServer: {
    command: `"${process.execPath}" "${VITE}" --port ${PORT} --strictPort --bypass-lock`,
    cwd: WEB,
    url: `http://localhost:${PORT}/src/features/policy/tests/harness.html`,
    reuseExistingServer: true,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
  projects: [
    { name: "desktop-1280", use: { viewport: { width: 1280, height: 800 } } },
    { name: "phone-390", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } },
  ],
});
