import { expect, test } from "@playwright/test";
import { FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { go, open } from "../../features/connect/e2e/harness/open.ts";

const root = "/s/" + FIXTURE_MULTISIG;
const aiApps = /\/src\/features\/mcp\/AiApps\.tsx(?:\?|$)/;

test("a delayed page hides previous controls and a late import cannot override Back @compact", async ({ page }) => {
  await open(page, "/settings");
  const release = Promise.withResolvers<void>();
  await page.route(aiApps, async route => {
    await release.promise;
    await route.continue();
  });
  const imported = page.waitForResponse(aiApps);
  try {
    await go(page, "/ai-apps");
    await expect(page.getByTestId("page-opening")).toHaveText("Opening AI apps…");
    await expect(page.getByTestId("s02-network")).toHaveCount(0);
    await expect(page.getByTestId("s27")).toHaveCount(0);
    await page.goBack();
    await expect(page.getByTestId("s02-network")).toBeVisible();
  } finally {
    release.resolve();
  }
  await (await imported).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByTestId("page-opening")).toHaveCount(0);
  await go(page, "/ai-apps");
  await expect(page.getByTestId("s27")).toBeVisible();
});

test("a missing page chunk has a keyboard recovery path that retains the original URL", async ({ page }) => {
  await open(page, "/");
  await page.route(aiApps, route => route.abort());
  await go(page, "/ai-apps");
  const retry = page.getByRole("alert").getByRole("button", { name: "Reload" });
  await expect(retry).toBeVisible();
  await page.unroute(aiApps);
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s27")).toBeVisible();
  await expect(page).toHaveURL(/\/ai-apps$/);
});

test("the local menu is reachable after a missing chunk without reloading or abandoning the tab", async ({ page }) => {
  await open(page, "/");
  await page.route(aiApps, route => route.abort());
  await go(page, "/ai-apps");
  const error = page.getByRole("alert");
  await expect(error).toContainText("unsaved changes");
  await expect(error).toContainText("pending transaction");
  const reload = await error.getByRole("button", { name: "Reload" }).boundingBox();
  const menu = await error.getByRole("link", { name: "Open menu" }).boundingBox();
  expect(reload!.height).toBeGreaterThanOrEqual(44);
  expect(menu!.height).toBeGreaterThanOrEqual(44);
  expect(menu!.x > reload!.x + reload!.width || menu!.y > reload!.y + reload!.height).toBe(true);
  await page.context().setOffline(true);
  await error.getByRole("link", { name: "Open menu" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("more")).toBeVisible();
  await expect(page).toHaveURL(/\/more$/);
  await expect(page.getByTestId("read-continuity")).toHaveCount(0);
  expect(await page.evaluate(() => performance.getEntriesByType("navigation").length)).toBe(1);
});

test("direct treasury links and deferred screens load with the intended scope", async ({ page }) => {
  test.setTimeout(75_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  await open(page, root + "/proposals/6");
  await expect(page.getByTestId("s10")).toBeVisible();
  await expect(page.locator("[data-panel=why]")).toHaveCount(1);
  for (const [path, id] of [
    ["/proposals/6/checks", "s18"], ["/proposals", "s09"], ["/assets", "s06"],
    ["/send", "s07"], ["/swap", "swap"], ["/import", "s14"], ["/hedge", "s20"],
    ["/positions", "s19"], ["/market", "s16"], ["/members", "s12"], ["/members/change", "wc"],
    ["/health", "s13"], ["/risk", "s21"], ["/limits", "s31"], ["/policy", "s23"],
    ["/agents", "s22"], ["/agents/runs", "s22"], ["", "s05"],
  ] as const) {
    await go(page, root + path);
    await expect(page.getByTestId(id)).toBeVisible();
    await expect(page.getByTestId("page-opening")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe(root + path);
  }
  await go(page, "/create");
  await expect(page.getByTestId("s04")).toBeVisible();
  await go(page, "/notifications");
  await expect(page.getByTestId("s26")).toBeVisible();
  await expect(page.getByTestId("page-opening")).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/notifications");
  expect(errors).toEqual([]);
});
