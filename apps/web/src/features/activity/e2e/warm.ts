/**
 * Global setup: opens S15 once before the specs. The dev server compiles the app on the first page
 * that asks for it, which on a busy machine can outlast the first spec's wait; after this every
 * spec starts on a warm server.
 */
import { chromium } from "@playwright/test";
import type { FullConfig } from "@playwright/test";

const RECORDED = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";

export default async function warm(config: FullConfig): Promise<void> {
  const use = config.projects[0]!.use;
  const browser = await chromium.launch(use.launchOptions);
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
    await page.goto(`${use.baseURL}/s/${RECORDED}/activity`, { timeout: 180_000 });
    await page.locator('[data-testid="s15-list"], [data-testid="s15-empty"], [data-testid="s15-error"]').first().waitFor({ timeout: 180_000 });
  } finally {
    await browser.close();
  }
}
