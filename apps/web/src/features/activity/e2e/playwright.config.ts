/**
 * Browser checks for S15 on the development build: the local chain, the fixture data and an
 * injected wallet. From the repository root:
 *   npx playwright test -c apps/web/src/features/activity/e2e/playwright.config.ts
 * Set CHROME to a Chrome binary when it is not at /usr/bin/google-chrome. Captures go to SHOTS,
 * by default /tmp/claude-1000/opensquadron-shots/WEB-21.
 */
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.ACTIVITY_PORT ?? 5221);
const SHOTS = process.env.SHOTS ?? "/tmp/claude-1000/opensquadron-shots/WEB-21";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  globalSetup: "./warm.ts",
  outputDir: `${SHOTS}/results`,
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    launchOptions: { executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] },
    serviceWorkers: "block",
    colorScheme: "light",
    timezoneId: "UTC",
    locale: "en-US",
    acceptDownloads: true,
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    cwd: "../../../..",
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
  projects: [
    { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } },
  ],
});
