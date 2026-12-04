/**
 * S06 on fixtures at both widths. From the repository root:
 *
 *   npx playwright test -c apps/web/src/features/assets/e2e/playwright.spec.config.ts
 *
 * The development server starts itself on port 4175 and serves the local data set; Chrome is
 * $CHROME_PATH, else /usr/bin/google-chrome when it exists, else the browser Playwright installed.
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
  outputDir: join(tmpdir(), "opensquadron-shots", "WEB-05", "test-results"),
  testMatch: "*.spec.ts",
  fullyParallel: true,
  reporter: [["list"]],
  timeout: 30_000,
  use: {
    baseURL: "http://localhost:4175",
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
  webServer: {
    command: "npm -w @opensquadron/web run dev -- --port 4175 --strictPort",
    cwd: root,
    url: "http://localhost:4175/src/features/assets/e2e/harness.html",
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
