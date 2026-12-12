/**
 * S21 acceptance on the offline data set, at 1280 x 800 and 390 x 844.
 *
 *   npx playwright test -c apps/web/src/features/risk/tests/playwright.config.ts
 *
 * Starts the Vite dev server (development builds read the local data set) and opens the state
 * page tests/harness.html, which mounts the real shell and screen.
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const WEB = fileURLToPath(new URL("../../../../", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../../../node_modules/vite/bin/vite.js", import.meta.url));
const chrome = process.env.CHROME_PATH ?? (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
const PORT = Number(process.env.S21_PORT ?? 5321);

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: join(tmpdir(), "opensquadron-s21-results"),
  timeout: 60_000,
  fullyParallel: true,
  workers: 4,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    colorScheme: "light",
    timezoneId: "UTC",
    locale: "en-US",
    launchOptions: { ...(chrome ? { executablePath: chrome } : {}), args: ["--no-sandbox"] },
  },
  webServer: {
    command: `"${process.execPath}" "${VITE}" --host 127.0.0.1 --port ${PORT} --strictPort --bypass-lock`,
    cwd: WEB,
    url: `http://127.0.0.1:${PORT}/src/features/risk/tests/harness.html`,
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
