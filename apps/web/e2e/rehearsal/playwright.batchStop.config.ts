/** The same restricted production preview and viewports used by the inspection rehearsal. */
import { defineConfig } from "@playwright/test";
import local from "./playwright.batch.config.ts";

export default defineConfig({
  ...local,
  testDir: ".",
  testMatch: process.env.OSQ_BATCH_STOP_MODE === "baseline" ? /batchStop\.rehearsal\.ts$/ : /batch(?:Stop)?\.rehearsal\.ts$/,
});
