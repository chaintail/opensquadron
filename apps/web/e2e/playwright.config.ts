/**
 * Consolidated Playwright configuration for the QA-01 web browser suite (all fixture flows
 * across desktop 1280x800 and phone 390x844 viewports).
 *
 * Run from the repository root:
 *   npm -w @opensquadron/web run e2e -- -c e2e/playwright.config.ts
 * Or (once apps/web/playwright.config.ts / package.json points here):
 *   npm -w @opensquadron/web run e2e
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
const VITE_BIN = fileURLToPath(new URL("../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = Number(process.env.E2E_PORT ?? 5501);
const CHROME = process.env.CHROME ?? process.env.CHROME_PATH;
const OUT = process.env.E2E_OUTPUT_DIR ?? join(tmpdir(), "opensquadron-e2e-results");

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  testIgnore: /rehearsal-(?:approve|payment)\.spec\.ts$/,
  outputDir: OUT,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 2,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: join(OUT, "report") }]] : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    launchOptions: {
      ...(CHROME ? { executablePath: CHROME } : {}),
      args: ["--no-sandbox"],
    },
  },
  projects: [
    {
      name: "desktop",
      use: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
    },
    {
      name: "phone",
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
    },
  ],
  webServer: {
    command: `"${process.execPath}" "${VITE_BIN}" --port ${PORT} --strictPort --bypass-lock`,
    cwd: WEB_ROOT,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env.CI,
    stdout: "ignore",
    stderr: "pipe",
    timeout: 120_000,
  },
});
