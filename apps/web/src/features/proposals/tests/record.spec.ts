import { expect, test, type Page } from "@playwright/test";
import { FORMER_MEMBER, KEYS, PINNED_NOW, WALLET_NAME, detailPath, injectWallet, listPath, urlFor } from "./support.ts";

async function open(page: Page, index: string) {
  await page.context().route("**/*", route =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.clock.setFixedTime(PINNED_NOW);
  await page.addInitScript(injectWallet, { key: KEYS.controller, name: WALLET_NAME });
  await page.goto(urlFor("records", detailPath(index)));
  await expect(page.getByTestId("s10-actions")).toBeVisible({ timeout: 20_000 });
}

test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

for (const [index, status] of [["1", "executed"], ["2", "rejected"], ["3", "cancelled"], ["4", "approved"], ["5", "active"]] as const) {
  test(`settings record • ${status} keeps original terms and recorded votes`, async ({ page }) => {
    await open(page, index);
    await expect(page.getByTestId("s10")).toHaveAttribute("data-status", status);
    await expect(page.getByTestId("s10-proposer")).toContainText("33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw");
    await expect(page.locator(".pd-who")).not.toContainText(/Agent|Treasury agent|Initiate|Propose only/i);
    await expect(page.getByTestId("s10-actions").locator("li")).toHaveText([FORMER_MEMBER, "1 approval", "1 minute 5 seconds"]);
    await expect(page.getByTestId("s10-sim-tag")).toHaveCount(0);
    await expect(page.locator(".pd-back .os-form")).toHaveCount(0);
    await expect(page.getByTestId("s10-flag-AGENT_CONFIG_PROPOSAL")).toHaveCount(0);
    for (const id of ["approve", "execute", "reject"]) await expect(page.getByTestId("s10-" + id)).toHaveCount(0);
    const votes = page.getByTestId("s10-approvals");
    await expect(votes).not.toContainText(/Not yet|Waiting on you|Director/i);
    await expect(votes).toContainText(status === "active" ? "No votes recorded" : FORMER_MEMBER);
    if (status === "approved") {
      await expect(page.getByTestId("s10-timing")).toContainText("can no longer execute");
      await expect(page.getByTestId("s10-cancel")).toBeEnabled();
    } else {
      await expect(page.getByTestId("s10-cancel")).toHaveCount(0);
      if (status === "active") await expect(page.getByTestId("s10")).toContainText("Voting is closed");
      else await expect(page.getByTestId("s10-decided")).toContainText(
        status === "executed" ? "took effect at execution" : "did not change");
    }
    if (status === "cancelled") await expect(votes.locator(".pd-signer").filter({ hasText: KEYS.treasurer }))
      .toHaveText([/Approved/, /Voted to cancel/]);
    if (status === "rejected") await expect(votes).toContainText("Rejected");
    expect(await page.locator(".pd-who, .pd-signer, .pd-ix__lines").evaluateAll(rows =>
      rows.every(r => r.scrollWidth <= r.clientWidth + 1))).toBe(true);
  });
}

test("settings record • actionable review keeps the real baseline, failure reasons and agent warning", async ({ page }) => {
  await open(page, "6");
  if (test.info().project.name === "390") await expect(page.locator(".pd-back .os-form")).toBeVisible();
  await expect(page.getByTestId("s10-actions")).toContainText(/Now: .*members/);
  await expect(page.getByTestId("s10-actions")).toContainText(/After: .*action fails/);
  await expect(page.getByTestId("s10-flag-AGENT_CONFIG_PROPOSAL")).toBeVisible();
  await expect(page.getByTestId("s10-approve")).toBeDisabled();
  await page.getByTestId("s10-ack").focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("s10-approve")).toBeEnabled();
  await page.goto(urlFor("records", listPath("active")));
  await expect(page.getByTestId("s09-row-6-agent")).toBeVisible();
  await expect(page.getByTestId("s09-row-5")).toBeVisible();
  await expect(page.getByTestId("s09-row-5-agent")).toHaveCount(0);
  await page.getByTestId("s09-tab-history").click();
  await expect(page.getByTestId("s09-row-1")).toBeVisible();
  await expect(page.getByTestId("s09-row-1-agent")).toHaveCount(0);
});

test("settings record • old provider projections with no original terms stay out of history", async ({ page }) => {
  await open(page, "1");
  await page.goto(urlFor("default", detailPath("1")));
  await expect(page.getByTestId("s10-actions")).toContainText("Original terms unavailable");
  await expect(page.getByTestId("s10-actions")).not.toContainText(/Now:|After:/);
});
