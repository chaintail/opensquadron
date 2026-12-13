/** The guarded creation config already disables recordings, external DNS and service workers. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /sparse\.rehearsal\.ts$/,
  projects: [{ name: "sparse-vault" }],
});
