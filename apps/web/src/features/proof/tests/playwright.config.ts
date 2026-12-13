/**
 * Build once with `npm -w @opensquadron/web run build` and run from the repository root with
 * `npx playwright test -c apps/web/src/features/proof/tests/playwright.config.ts`.
 * PROOF_DIST can point to an isolated production output directory instead of apps/web/dist.
 */
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = Number(process.env.PORT ?? 5342);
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
  webServer: {
    command: `node ../../node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port ${port} --strictPort --outDir "$PROOF_DIST"`,
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
    env: { PROOF_DIST: process.env.PROOF_DIST ?? "dist" },
    url: origin,
    reuseExistingServer: false,
  },
});
