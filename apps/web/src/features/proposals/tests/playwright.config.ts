/**
 * Browser checks for S09 and S10 at 390 and 1280 px on the fixture data set.
 *
 *   npx playwright test -c apps/web/src/features/proposals/tests/playwright.config.ts
 */
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const WEB_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const PORT = Number(process.env.S10_PORT ?? 5197);

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "/tmp/claude-1000/opensquadron-shots/WEB-06/playwright",
  use: { launchOptions: { executablePath: process.env.CHROME, args: ["--no-sandbox"] }, baseURL: `http://127.0.0.1:${PORT}`, timezoneId: "UTC", locale: "en-GB" },
  webServer: {
    command: `npx --no-install vite --host 127.0.0.1 --port ${PORT} --strictPort --bypass-lock`,
    cwd: WEB_ROOT,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "390", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, browserName: "chromium" } },
    { name: "1280", use: { viewport: { width: 1280, height: 800 }, browserName: "chromium" } },
  ],
});
