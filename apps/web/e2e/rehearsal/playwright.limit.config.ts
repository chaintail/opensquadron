/** Local production rehearsal with disposable keys, DNS denied and recording disabled. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /limit\.rehearsal\.ts$/,
  projects: [{ name: "spending-limits" }],
});
