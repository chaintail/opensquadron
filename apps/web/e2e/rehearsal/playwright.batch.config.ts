/** Pin an offline, production-only preview with no screenshots, persisted traces or real wallet. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

if (process.env.OSQ_REHEARSAL_MODE !== "testkit") throw new Error("Batch review runs only on LiteSVM.");

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /batch\.rehearsal\.ts$/,
  projects: [
    { name: "batch-desktop", use: { viewport: { width: 1280, height: 800 } } },
    { name: "batch-phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark" } },
  ],
});
