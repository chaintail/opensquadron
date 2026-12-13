/**
 * Run from the repository root with
 * `npx playwright test -c apps/web/src/features/proof/tests/playwright.config.ts`.
 * Builds in a temporary directory. To test a specific production output without
 * changing it, set PROOF_DIST to its absolute path or a path relative to apps/web.
 */
import { defineConfig } from "@playwright/test";

const port = Number(process.env.PORT ?? 5342);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid proof preview port");
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: "proof.spec.ts",
  workers: 1,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: origin,
    serviceWorkers: "block",
    locale: "en-US",
    reducedMotion: "reduce",
    permissions: ["clipboard-write", "clipboard-read"],
    launchOptions: { executablePath: process.env.CHROME_PATH },
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 }, colorScheme: "light" } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, colorScheme: "dark", hasTouch: true, isMobile: true } },
  ],
  globalSetup: "./proofPreview.ts",
});
