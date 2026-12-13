import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

/** The local config disables captures, service workers and non-loopback DNS. */
export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /venue\.rehearsal\.ts$/,
  projects: [{ name: "desktop-venue", use: { viewport: { width: 1360, height: 880 } } }],
});
