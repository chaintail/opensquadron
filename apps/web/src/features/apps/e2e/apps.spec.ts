import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { bootFixturePage, walletSignedCount } from "../../../../e2e/support/page.ts";

const ms = multisigPda(snapshot.createKey);
const base = `/s/${ms}/apps`;

async function bounds(page: Page) {
  const problems = await page.evaluate(() => {
    const issues: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) issues.push("document");
    for (const element of document.querySelectorAll<HTMLElement>(
      '.os-apps-page, .os-apps-page :is(button,input,code,summary,li,p), .os-apps-review :is(button,a,code,p,h2,summary,li)')) {
      const r = element.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      // The editable single-line field may scroll its own value. Its box must stay within the page.
      const clipped = !(element instanceof HTMLInputElement) && element.scrollWidth > element.clientWidth + 1;
      if (r.left < -1 || r.right > innerWidth + 1 || clipped)
        issues.push(element.dataset.testid || element.tagName + " " + element.className);
    }
    return issues;
  });
  expect(problems).toEqual([]);
}

for (const width of [320, 390, 768, 1280]) for (const scheme of ["light", "dark"] as const) {
  test(`directory, custom site and review at ${width} in ${scheme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 820 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const h = await bootFixturePage(page, { identity: scheme === "light" ? "wallet" : "watch" });
    const leaks: string[] = [];
    page.on("request", r => { if (!r.url().startsWith("http://localhost:") && r.resourceType() !== "websocket") leaks.push(new URL(r.url()).hostname); });
    await page.goto(base);
    await expect(page.getByTestId("apps-key")).toHaveText(vaultPda(ms, 0), { timeout: 20_000 });
    await bounds(page);
    await page.getByTestId("apps-vault-select").selectOption("1");
    await expect(page.getByTestId("apps-key")).toHaveText(vaultPda(ms, 1));
    await expect(page.getByTestId("apps-import")).toHaveAttribute("href", `/s/${ms}/import?vault=1`);
    await page.getByTestId("apps-site-swap").focus();
    await page.keyboard.press("Enter");
    const review = page.getByTestId("apps-review-site");
    await expect(review).toBeVisible();
    await expect(page.getByTestId("apps-origin")).toHaveText("https://jup.ag");
    await expect(review).toContainText(vaultPda(ms, 1));
    await expect(review).toContainText("stays disconnected");
    await expect(page.getByTestId("apps-connect")).toHaveCount(0);
    await expect(page.getByTestId("apps-open-site")).toHaveAttribute("rel", "noopener noreferrer");
    const setup = review.getByTestId("apps-review-setup");
    const toggle = setup.locator("summary");
    await expect(setup).not.toHaveAttribute("open");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(setup).toHaveAttribute("open");
    await expect(setup).toContainText("Load unpacked");
    await expect(setup).toContainText("iPhone or Android");
    await expect(setup).toContainText("Open with companion");
    await expect(setup).toContainText("app.opensquadron.com");
    await expect(setup.locator("a,button")).toHaveCount(0);
    await bounds(page);
    await page.keyboard.press("Space");
    await expect(setup).not.toHaveAttribute("open");
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();
    await expect(page.getByTestId("apps-site-swap")).toBeFocused();
    const input = page.getByTestId("apps-url");
    await input.fill("https://example.test/login?user=test");
    await input.press("Enter");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(review).toBeHidden();
    await expect(page.getByTestId("apps-origin")).toHaveCount(0);
    await bounds(page);
    const custom = "a".repeat(57) + ".example.test";
    await input.fill(custom);
    await page.getByTestId("apps-check-site").click();
    await expect(review).toContainText("Check every character");
    await expect(page.getByTestId("apps-origin")).toHaveText("https://" + custom);
    await expect(page.getByTestId("apps-open-site")).toHaveAttribute("href", "https://" + custom + "/");
    await bounds(page);
    await review.getByRole("button", { name: "Cancel" }).click();
    const directoryHelp = page.getByTestId("apps-setup");
    await directoryHelp.locator("summary").click();
    await expect(directoryHelp).toContainText("reload it and refresh Apps");
    await expect(directoryHelp.locator("code")).toHaveText("bchnjafljcaeaampbhabfhmgknfhflmp");
    await page.getByTestId("apps-guide").locator("summary").click();
    await expect(page.getByTestId("apps-guide")).toContainText("several SOL or checked token payments");
    await expect(page.getByTestId("apps-guide")).toContainText("Each payment counts");
    await expect(page.getByTestId("apps-guide")).toContainText("Requests for multiple transactions, login signatures");
    await expect(page.getByTestId("apps-guide")).toContainText("checked token transfer");
    await expect(page.getByTestId("apps-guide")).toContainText("Voting and execution happen separately");
    await bounds(page);
    expect(leaks).toEqual([]);
    expect(await walletSignedCount(page)).toBe(0);
    h.assertClean();
  });
}

test("missing clipboard permission selects the correct address and Import keeps that vault", async ({ page }) => {
  const h = await bootFixturePage(page, { identity: "watch" });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto(base);
  await page.getByTestId("apps-vault-select").selectOption("1");
  await page.getByTestId("apps-copy").click();
  await expect(page.getByTestId("apps-vault")).toContainText("Copy the selected address");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(vaultPda(ms, 1));
  await page.getByTestId("apps-import").click();
  await expect(page.getByTestId("s14-vault")).toHaveValue("1");
  h.assertClean();
});

test("the site opens only on an explicit visit, with no address, opener or referrer", async ({ page }) => {
  const h = await bootFixturePage(page);
  await page.context().route("https://jup.ag/**", r => r.fulfill({ contentType: "text/html", body: "<title>Local site</title>" }));
  await page.goto(base);
  await page.getByTestId("apps-site-swap").click();
  expect(page.context().pages()).toHaveLength(1);
  const tab = page.context().waitForEvent("page");
  await page.getByTestId("apps-open-site").click();
  const site = await tab;
  await site.waitForLoadState();
  expect(await site.evaluate(() => [location.href, window.opener, document.referrer])).toEqual(["https://jup.ag/", null, ""]);
  expect(await walletSignedCount(page)).toBe(0);
  h.assertClean();
});

test("never advertise or copy a vault address that fails derivation", async ({ page }) => {
  const h = await bootFixturePage(page);
  await page.goto(`/s/${snapshot.multisig}/apps`);
  await expect(page.getByTestId("apps-vault-error")).toContainText("couldn’t verify");
  for (const id of ["key", "copy", "import", "url", "connect"]) await expect(page.getByTestId("apps-" + id)).toHaveCount(0);
  h.assertClean();
});
