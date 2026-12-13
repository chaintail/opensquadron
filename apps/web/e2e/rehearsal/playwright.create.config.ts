/** Local production preview with disposable keys. Keep it out of the normal dev and scheduled suites. */
import { defineConfig } from "@playwright/test";
import base from "../playwright.rehearsal.config.ts";

if (process.env.OSQ_REHEARSAL_MODE !== "testkit") throw new Error("Creation rehearsal is LiteSVM only.");

export default defineConfig({
  ...base,
  testDir: ".",
  testMatch: /create\.rehearsal\.ts$/,
  use: {
    ...base.use,
    trace: "off",
    screenshot: "off",
    video: "off",
    launchOptions: {
      ...base.use?.launchOptions,
      args: [
        ...base.use?.launchOptions?.args ?? [],
        "--no-proxy-server",
        "--host-resolver-rules=EXCLUDE localhost, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND",
      ],
    },
  },
});
