/**
 * The 390 px signing check, run against the built app. `build.mjs` builds the web app in
 * development mode (so the local chain and fixture data are in the bundle) into $OUT and this
 * config serves that folder with `vite preview`. Run from apps/web:
 *
 *   node e2e-mobile/build.mjs && npx playwright test -c e2e-mobile/playwright.config.ts
 *
 * Chrome: $CHROME, else /usr/bin/google-chrome. Captures: $SHOTS.
 * One project only: the phone at 390 px with touch. Nothing here proves a real wallet; see CHECKLIST.md.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 5224);
const WEB_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const OUT = process.env.OUT ?? "/tmp/claude-1000/opensquadron-shots/WEB-24/dist";
const RESULTS = process.env.SHOTS ?? "/tmp/claude-1000/opensquadron-shots/WEB-24";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  outputDir: `${RESULTS}/results`,
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    launchOptions: { executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] },
    serviceWorkers: "block",
    screenshot: "only-on-failure",
    timezoneId: "UTC",
    locale: "en-GB",
  },
  webServer: {
    command: `npx vite preview --outDir ${OUT} --port ${PORT} --strictPort`,
    cwd: WEB_ROOT,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [
    { name: "phone-390", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } },
  ],
});
