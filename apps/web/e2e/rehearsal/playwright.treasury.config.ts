/** The guarded local config disables recordings, service workers and non-loopback DNS. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.create.config.ts";

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: /treasury\.rehearsal\.ts$/,
  projects: [{ name: "established-treasury", use: { viewport: { width: 1280, height: 800 } } }],
});
