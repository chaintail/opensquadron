/** Static request handoff between two isolated users of the same disposable ledger. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /request\.rehearsal\.ts$/,
  projects: [{ name: "payment-requests" }],
});
