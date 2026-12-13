/**
 * S12 changes acceptance on the offline data set, at 1280 x 800 and 390 x 844.
 *
 *   npx playwright test -c apps/web/src/features/members-change/tests/playwright.config.ts
 *
 * Starts the Vite dev server (development builds read the local data set and the in-memory chain)
 * and opens tests/harness.html, which mounts the real app on the change screen.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = Number(process.env.S12C_PORT ?? 5352);

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: join(tmpdir(), "opensquadron-s12c-results"),
  timeout: 60_000,
  fullyParallel: true,
  workers: 4,
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${PORT}`, reducedMotion: "reduce", ...(process.env.CHROME_PATH ? { launchOptions: { executablePath: process.env.CHROME_PATH } } : {}) },
  webServer: {
    command: `"${process.execPath}" "${VITE}" --port ${PORT} --strictPort --bypass-lock`,
    cwd: WEB,
    url: `http://localhost:${PORT}/src/features/members-change/tests/harness.html`,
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
