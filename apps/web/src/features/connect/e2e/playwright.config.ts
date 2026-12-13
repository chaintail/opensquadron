/**
 * Screen specs for S01 to S03 and S26 at 1280 and 390 px, on the fixture data of a development
 * build. Run from apps/web:
 *
 *   npx playwright test -c src/features/connect/e2e/playwright.config.ts
 *   SHOTS_DIR=/tmp/shots npx playwright test -c src/features/connect/e2e/playwright.config.ts   (also writes captures)
 *
 * Chrome: $CHROME_PATH, else the installed Google Chrome.
 */
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 5463);
const chrome = process.env.CHROME_PATH;

export default defineConfig({
  testDir: "../..",
  testMatch: "**/e2e/*.spec.ts",
  fullyParallel: true,
  retries: 0,
  reporter: [["list"]],
  timeout: 30_000,
  expect: { timeout: 5_000 },
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "en-US",
    serviceWorkers: "block",
    timezoneId: "UTC",
    colorScheme: "light",
    reducedMotion: "reduce",
    ...(chrome ? { launchOptions: { executablePath: chrome } } : { channel: "chrome" as const }),
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } },
  ],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    cwd: "../../../..",
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    stdout: "ignore",
    stderr: "ignore",
    timeout: 60_000,
  },
});
