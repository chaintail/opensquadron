import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const port = Number(process.env.PORT ?? 5224);
const baseURL = `http://localhost:${port}`;
const phone = { hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
const regular = { ...phone, viewport: { width: 390, height: 844 } };
const chromium = { browserName: "chromium" as const,
  ...(process.env.CHROME ? { launchOptions: { executablePath: process.env.CHROME } } : {}) };

export default defineConfig({
  testDir: ".",
  testMatch: "mobile.spec.ts",
  outputDir: join(process.env.SHOTS ?? join(tmpdir(), "opensquadron-mobile"), "results"),
  timeout: 90_000,
  expect: { timeout: 12_000 },
  forbidOnly: true,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL,
    actionTimeout: 12_000,
    serviceWorkers: "block",
    timezoneId: "America/New_York",
    locale: "en-US",
  },
  webServer: {
    command: "node e2e-mobile/build.mjs preview",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [
    { name: "phone-390", use: { ...chromium, ...regular } },
    { name: "phone-360", use: { ...chromium, ...phone, viewport: { width: 360, height: 800 } } },
    { name: "webkit-390", use: { browserName: "webkit", ...regular } },
  ],
});
