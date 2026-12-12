import { expect } from "@playwright/test";
import type { Page, Request } from "@playwright/test";

/** A VM interface change can interrupt localhost imports before the app has mounted.
 * Reload only an unmounted fixture with that exact Chromium network failure. Never retry an assertion.
 */
export async function openFixture(page: Page, url: string, rootId: string) {
  const errors: string[] = [];
  const onFailure = (request: Request) => {
    if (request.resourceType() === "script") errors.push(`${new URL(request.url()).pathname} ${request.failure()?.errorText}`);
  };
  page.on("requestfailed", onFailure);
  try {
    await page.goto(url);
    if (errors.some((s) => s.endsWith(" net::ERR_NETWORK_CHANGED")) && !(await page.getByTestId(rootId).count())) {
      await page.goto(url);
    }
    await expect(page.getByTestId(rootId), `Open ${rootId}. ${errors.slice(0, 2).join(" ")}`).toBeVisible({ timeout: 15_000 });
  } finally {
    page.off("requestfailed", onFailure);
  }
}
