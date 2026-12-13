/** The shared testkit-only config disables external DNS, service workers and all recording. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /source\.rehearsal\.ts$/,
  projects: [{ name: "token-sources" }],
});
