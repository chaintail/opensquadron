import { test, expect } from "@playwright/test";

test("Signing review exposes one busy purpose, pauses offline and restores focus after a retry", async ({ page }) => {
  await page.context().route("**/*", r => new URL(r.request().url()).hostname === "127.0.0.1" ? r.continue() : r.abort());
  const path = "/s/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a/proposals/6/sign";
  await page.goto("/src/features/sign/e2e/harness.html?holdReads=1&at=" + encodeURIComponent(path));
  const main = page.getByRole("main");
  const review = main.getByRole("region", { name: "Signing review" });
  await expect(review).toHaveAttribute("aria-busy", "true", { timeout: 15_000 });
  await expect(main.getByRole("status").filter({ hasText: "Loading signing review…" })).toHaveCount(1);
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  expect(nodes.some(n => !n.ignored && n.name?.value === "Signing review"
    && n.properties?.some(p => p.name === "busy" && p.value.value))).toBe(true);
  expect(nodes.filter(n => !n.ignored && n.role?.value === "StaticText" && n.name?.value === "Loading signing review…")).toHaveLength(1);
  await expect(review.locator("button, a, input, [tabindex]")).toHaveCount(0);
  expect(await review.ariaSnapshot()).not.toMatch(/SOL|0 of 0|#00|[Pp]ass|[Ss]imulated/);

  await page.evaluate(() => {
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("fail-sign-read"));
  });
  await expect(review).toContainText("Offline. Reconnect to load the signing review.");
  await expect(review).not.toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const retry = review.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible({ timeout: 15_000 });
  await expect(review).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByText("Loading signing review…", { exact: true })).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("resume-sign-read")));
  await retry.focus();
  await retry.press("Enter");
  await expect(page.getByTestId("sign-strip")).toBeVisible();
  await expect(review).toBeFocused();
  await expect(review).not.toHaveAttribute("aria-busy", "true");
});
