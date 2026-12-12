import { defineConfig } from "@playwright/test";

const web = `${import.meta.dirname}/../../../..`;
const port = Number(process.env.CREATE_CHECK_PORT ?? 5248);

/** Runs the S04 checks against the development server, which serves the fixture data. */
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 60_000,
  fullyParallel: true,
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${port}`, serviceWorkers: "block", ...(process.env.CHROME_PATH ? { launchOptions: { executablePath: process.env.CHROME_PATH } } : {}) },
  webServer: { command: `npx vite --port ${port} --strictPort`, cwd: web, url: `http://localhost:${port}`, reuseExistingServer: true, timeout: 60_000 },
  projects: [
    { name: "phone", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
});
