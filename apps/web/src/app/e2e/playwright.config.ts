/** Run from apps/web with npx playwright test --config src/app/e2e/playwright.config.ts. */
import { defineConfig } from "@playwright/test";
import shared from "../../features/connect/e2e/playwright.config.ts";

if (!shared.webServer || Array.isArray(shared.webServer)) throw new Error("The shell tests require the shared Vite server.");

export default defineConfig({
  ...shared,
  testDir: ".",
  testMatch: ["quickFind.spec.ts", "watch.spec.ts", "loading.spec.ts", "startup.spec.ts", "attention.spec.ts", "offline.spec.ts", "signing.spec.ts"],
  workers: 1,
  webServer: { ...shared.webServer, cwd: "../../.." },
  projects: [
    ...shared.projects ?? [],
    { name: "small", grep: /@compact/, use: { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true } },
  ],
});
