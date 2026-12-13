import { defineConfig } from "@playwright/test";

const port = Number(process.env.APPS_PORT || "5330");
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: ".", testMatch: "*.spec.ts", reporter: [["list"]], workers: 1, timeout: 60_000,
  outputDir: process.env.APPS_OUTPUT || "/tmp/osq-apps",
  use: {
    baseURL, serviceWorkers: "block", timezoneId: "America/New_York",
    ...(process.env.CHROME ? { launchOptions: { executablePath: process.env.CHROME } } : {}),
  },
  webServer: {
    command: `npx vite --host localhost --port ${port} --strictPort`, cwd: "../../../..",
    url: baseURL, reuseExistingServer: false, timeout: 60_000,
  },
});
