import { defineConfig } from "@playwright/test";

const port = Number(process.env.POSITIONS_PORT ?? 5192);
export default defineConfig({
  testDir: ".", testMatch: /.*\.spec\.ts$/, workers: 1,
  timeout: 40_000, reporter: [["list"]],
  outputDir: process.env.S19_OUTPUT_DIR ?? "test-results/s19",
  use: { baseURL: `http://localhost:${port}`, launchOptions: { executablePath: process.env.CHROME_PATH } },
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    cwd: "../../../..", url: `http://localhost:${port}/src/features/positions/check/index.html`,
    reuseExistingServer: false, timeout: 60_000,
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true } },
  ],
});
