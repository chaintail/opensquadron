/**
 * Browser checks for S11 on the development build: the local chain, the fixture data and an
 * injected wallet. Run from apps/web:
 *   npx playwright test -c src/features/sign/e2e/playwright.config.ts
 * Set CHROME to a Chrome binary when it is not at /usr/bin/google-chrome.
 */
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.S11_PORT ?? 5207);

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  outputDir: process.env.SHOTS ? `${process.env.SHOTS}/results` : "/tmp/claude-1000/opensquadron-shots/WEB-07/results",
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    launchOptions: { executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] },
    serviceWorkers: "block",
  },
  webServer: {
    command: `npx --no-install vite --host 127.0.0.1 --port ${PORT} --strictPort --bypass-lock`,
    cwd: "../../../..",
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } },
  ],
});
