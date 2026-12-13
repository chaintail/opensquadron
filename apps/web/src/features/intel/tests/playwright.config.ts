/**
 * Browser checks for the intelligence panel and S18 at 390 and 1280 px.
 *
 *   npx playwright test -c apps/web/src/features/intel/tests/playwright.config.ts
 */
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const WEB_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const PORT = Number(process.env.OSQ_INTEL_PORT ?? 5392);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error("Invalid local test port");

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "/tmp/claude-1000/opensquadron-shots/WEB-16/playwright",
  use: { launchOptions: { executablePath: process.env.CHROME, args: ["--no-sandbox", "--no-proxy-server", "--host-resolver-rules=EXCLUDE localhost, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND"] }, baseURL: `http://127.0.0.1:${PORT}`, timezoneId: "UTC", locale: "en-GB" },
  webServer: {
    command: `npx --no-install vite --host 127.0.0.1 --port ${PORT} --strictPort --bypass-lock`,
    cwd: WEB_ROOT,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "390", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, browserName: "chromium" } },
    { name: "1280", use: { viewport: { width: 1280, height: 800 }, browserName: "chromium" } },
  ],
});
