import { expect, test } from "@playwright/test";
import { open } from "../../connect/e2e/harness/open.ts";
import { creation, creationRequests, founder, receiptKey, returning, reviewCreation, savedReceipt } from "../../squadrons/e2e/creation.ts";

for (const list of ["empty", "one", "partial", "unavailable"] as const) {
  test(`a returning founder can check their saved creation from Home with ${list} listed`, async ({ page, isMobile }) => {
    const requests = creationRequests(page);
    await open(page, "/", { ...founder, scenario: { list }, storage: returning });
    const link = page.getByTestId("landing-resume-create");
    await expect(link).toBeVisible();
    await expect(page.getByTestId(list === "one" || list === "partial" ? "landing-switch" : "landing-add")).toBeVisible();
    if (list === "partial") await expect(page.getByTestId("landing-unavailable")).toBeVisible();
    if (list === "unavailable") {
      await expect(page.getByTestId("landing-error")).toBeVisible();
      await expect(page.getByTestId("landing-unavailable")).toHaveCount(0);
      await expect(page.getByTestId("landing-nav")).toHaveCount(0);
    }
    await expect(page.getByTestId("landing-create")).toHaveCount(0);
    await expect(page.locator('main a[href="/create"]')).toHaveCount(1);
    expect(requests).toEqual([]);
    await reviewCreation(page, link, page.getByRole("navigation", { name: "Squadron options" }), isMobile);
    await page.evaluate(key => {
      localStorage.removeItem(key);
      window.dispatchEvent(new Event("pageshow"));
    }, receiptKey);
    await expect(link).toHaveCount(0);
    await expect(page.getByTestId("landing-create")).toHaveText(/Create a squadron/);
  });
}

test("watching the exact founder address keeps the ordinary welcome and never imports receipt validation", async ({ page }) => {
  const requests = creationRequests(page);
  page.on("request", request => { if (request.url().includes("/create/receipt.ts")) requests.push("validator"); });
  await open(page, "/", { scenario: { list: "empty" },
    storage: { [receiptKey]: savedReceipt, "opensquadron.watch.v1": creation.creator } });
  await expect(page.getByTestId("landing-create")).toBeVisible();
  await expect(page.getByTestId("landing-resume-create")).toHaveCount(0);
  await expect(page.getByTestId("landing-welcome")).toBeVisible();
  expect(requests).toEqual([]);
});
