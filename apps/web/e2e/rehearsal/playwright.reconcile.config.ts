/** Separate from the scheduled flow. No real wallet, trace, screenshots, or remote sites. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";
export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /reconcile\.rehearsal\.ts$/,
  projects: [{ name: "payment-reconciliation" }],
  timeout: 180_000,
});
