/**
 * Browser checks for the "Why" panel in S10 at 390 and 1280 px on the fixture data set.
 *
 *   npx playwright test -c apps/web/src/panels/why/tests/playwright.config.ts
 */
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const WEB_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = Number(process.env.WHY_PORT ?? 5223);

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: `/tmp/opensquadron-WEB-23-playwright-${PORT}`,
  use: { launchOptions: { executablePath: process.env.CHROME }, baseURL: `http://localhost:${PORT}`, timezoneId: "UTC", locale: "en-GB" },
  webServer: {
    command: `"${process.execPath}" "${VITE}" --bypass-lock --port ${PORT} --strictPort`,
    cwd: WEB_ROOT,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "390", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, browserName: "chromium" } },
    { name: "1280", use: { viewport: { width: 1280, height: 800 }, browserName: "chromium" } },
  ],
});
