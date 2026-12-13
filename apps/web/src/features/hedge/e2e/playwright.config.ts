/**
 * S20 checks on the offline page (harness.html, the ledger data set of ../ledger.ts, fixture chain).
 *   npx playwright test -c apps/web/src/features/hedge/e2e/playwright.config.ts
 * Renders for review: set S20_SHOTS_DIR to a folder; render.spec.ts writes every state there.
 */
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.HEDGE_PORT ?? 5181);

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: [["list"]],
  outputDir: process.env.S20_OUTPUT_DIR ?? "test-results/s20",
  use: { baseURL: `http://localhost:${PORT}`, launchOptions: { executablePath: process.env.CHROME_PATH } },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    cwd: "../../../..",
    url: `http://localhost:${PORT}/src/features/hedge/e2e/harness.html`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true } },
  ],
});
