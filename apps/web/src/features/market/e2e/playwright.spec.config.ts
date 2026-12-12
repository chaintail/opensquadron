/**
 * S16 and S17 on fixtures at both widths. From the repository root:
 *
 *   npx playwright test -c apps/web/src/features/market/e2e/playwright.spec.config.ts
 *
 * The development server starts itself on port 5392 and serves the local data set. The spec named
 * server.spec.ts also starts the local market server (e2e/testsupport/local-server.ts) on port 4191 and
 * reads the call list from it over the wire. Chrome is $CHROME_PATH, else /usr/bin/google-chrome
 * when it exists, else the browser Playwright installed.
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const chrome = process.env.CHROME_PATH ?? (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
const launchOptions = { ...(chrome ? { executablePath: chrome } : {}), args: ["--no-sandbox"] };

export default defineConfig({
  testDir: ".",
  outputDir: join(tmpdir(), "opensquadron-shots", "WEB-17", "test-results"),
  testMatch: "*.spec.ts",
  fullyParallel: true,
  reporter: [["list"]],
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:5392",
    colorScheme: "light",
    reducedMotion: "reduce",
    timezoneId: "UTC",
    locale: "en-US",
    launchOptions,
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
  ],
  webServer: [
    {
      command: "npm -w @opensquadron/web run dev -- --host 127.0.0.1 --port 5392 --strictPort --bypass-lock",
      cwd: root,
      url: "http://127.0.0.1:5392/src/features/market/e2e/harness.html",
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "node apps/web/src/features/market/e2e/testsupport/local-server.ts --port 4191",
      cwd: root,
      url: "http://127.0.0.1:4191/v1/market/calls",
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
