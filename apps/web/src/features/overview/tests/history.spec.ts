import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const ROOT = "/s/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";

async function open(page: Page, state: string) {
  await page.route(/^https?:\/\/(?!localhost:)/, route => route.abort());
  await page.goto(`/src/features/overview/tests/harness.html?state=window-${state}`);
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("s05-needs")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s05-error")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveCount(state.includes("wallet=") ? 0 : 1);
}

async function onlyHead(page: Page, guest = false) {
  const requests = await page.evaluate(() => window.__s05.historyRequests);
  // Development effect replay can restart the first read. An old page or
  // whole-ledger request must never be needed for the home screen.
  expect(requests.includes("decisions")).toBe(!guest);
  expect([...new Set(requests.filter(read => read !== "decisions"))]).toEqual(["head"]);
}

async function incomplete(page: Page) {
  const note = page.getByTestId("s05-open-incomplete");
  await expect(note).toBeVisible();
  await expect(note).toHaveAttribute("role", "status");
  await expect(page.getByTestId("s05-empty")).toHaveCount(0);
  await expect(page.locator("#s05-needs-title .os-sh__cnt")).toHaveCount(0);
  await expect(page.getByTestId("s05-all-proposals")).toHaveAttribute("href", `${ROOT}/proposals?tab=active`);
  expect(await note.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test("a failed complete decision read keeps the public window, vault quantities and review link", async ({ page }) => {
  await page.route(/^https?:\/\/(?!localhost:)/, route => route.abort());
  await page.goto("/src/features/overview/tests/harness.html?state=window-unavailable");
  await expect(page.getByTestId("s05-error")).toContainText("treasury value and health checks");
  await expect(page.getByTestId("s05-holdings")).toContainText(/15,230\.00\sUSDC/);
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toBeVisible();
  await expect(page.getByTestId("s05-receive")).toBeVisible();
  await incomplete(page);
  await onlyHead(page);
});

test("an empty sparse window is not an empty queue and offers the proposal inbox", async ({ page }) => {
  await open(page, "gap");
  await incomplete(page);
  await onlyHead(page);
  await page.getByTestId("s05-all-proposals").press("Enter");
  await expect(page).toHaveURL(new RegExp(`${ROOT}/proposals\\?tab=active$`));
  await expect(page.getByTestId("s09-partial-empty")).toBeVisible();
  const cursor = page.getByTestId("s09-earlier-cursor");
  await expect(cursor).toHaveText("Before #952");
  await onlyHead(page);
  await page.getByTestId("s09-earlier").press("Enter");
  await expect(page.getByTestId("s09-row-905")).toHaveAttribute("data-state", "ready");
  await expect(cursor).toHaveText("Before #902");

  // Even with a stale, multi-page inbox, going home must not re-read old pages.
  const invalidated = await page.evaluate(async () => {
    const client = window.__s05.client;
    const pages = client.getQueryCache().getAll().find(q => q.queryKey[3] === "useProposals" && q.queryKey[5] === "history");
    if (!pages) return false;
    await client.invalidateQueries({ queryKey: pages.queryKey, exact: true, refetchType: "none" });
    return pages.state.isInvalidated;
  });
  expect(invalidated).toBe(true);
  await page.goBack();
  await incomplete(page);
  const requests = await page.evaluate(() => window.__s05.historyRequests);
  expect(requests.filter(r => r !== "head" && r !== "decisions")).toEqual(["952"]);
});

test("incomplete discovery retains known decisions and stale recovery refreshes only the head", async ({ page }) => {
  await open(page, "open");
  const row = page.getByTestId("s05-needs-row-0");
  await expect(row).toHaveAttribute("href", `${ROOT}/proposals/1001`);
  await expect(row).toContainText("Review & vote");
  await incomplete(page);
  await page.evaluate(() => window.__s05.failNow());
  await expect(page.getByTestId("s05-needs")).toContainText("Saved proposals");
  await expect(row).not.toContainText("Review & vote");
  await incomplete(page);
  await page.evaluate(() => window.__s05.recover());
  await page.getByTestId("s05-error").getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s05-empty")).toHaveText(/No open proposals/);
  await expect(page.getByTestId("s05-open-incomplete")).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId("s05-all-proposals")).toHaveAttribute("href", `${ROOT}/proposals?tab=history`);
  await onlyHead(page);
});

test("older verified open rows count even though archived history still has a cursor", async ({ page }) => {
  await open(page, "older");
  await expect(page.getByTestId("s05-open-incomplete")).toHaveCount(0);
  await expect(page.locator("#s05-needs-title .os-sh__cnt")).toHaveText("1");
  const ready = page.getByTestId("s05-needs-row-0");
  await expect(ready).toHaveAttribute("href", `${ROOT}/proposals/5`);
  await expect(ready).toContainText("Review to execute");
  const blocked = page.getByTestId("s05-needs-row-1");
  await expect(blocked).toHaveAttribute("href", `${ROOT}/proposals/1?tab=active`);
  await expect(blocked).toContainText("Stale settings change");
  await expect(page.getByTestId("s05-needs-row-2")).toHaveCount(0);
  await onlyHead(page);
});

test("a nonmember sees the bounded public queue without a personal decision lookup", async ({ page }) => {
  await open(page, "open&wallet=HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a");
  await expect(page.getByTestId("s05-needs")).toContainText("This wallet isn’t a member");
  await expect(page.getByTestId("s05-needs-row-0")).not.toContainText("Review & vote");
  await incomplete(page);
  await onlyHead(page, true);
});

test("a disputed decision remains blocked while other open items are unknown", async ({ page }) => {
  await open(page, "blocked");
  await incomplete(page);
  const row = page.getByTestId("s05-needs-row-0");
  await expect(row).toHaveAttribute("href", `${ROOT}/proposals/1001?tab=active`);
  await expect(row).toContainText("Approval blocked");
  await expect(row).not.toContainText("Review & vote");
  await onlyHead(page);
});
