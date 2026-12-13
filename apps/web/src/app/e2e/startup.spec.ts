import { expect, test } from "@playwright/test";
import { FIXTURE_MULTISIG } from "../../data/fixture/index.ts";

const send = "/s/" + FIXTURE_MULTISIG + "/send?vault=0&mint=SOL#local-only";
const entry = /\/src\/app\/main\.tsx(?:\?|$)/;
const mount = /\/src\/app\/mount\.tsx(?:\?|$)/;

test.beforeEach(async ({ page, baseURL }) => {
  const host = new URL(baseURL!).origin;
  await page.route("**/*", route => {
    const req = route.request();
    return req.method() === "GET" && new URL(req.url()).origin === host ? route.continue() : route.abort();
  });
});

for (const [name, target] of [["entry", entry], ["mount", mount]] as const) {
  test("a missing " + name + " offers one explicit reload on the original send route", async ({ page }) => {
    let documents = 0;
    page.on("request", req => { if (req.resourceType() === "document") documents++; });
    await page.route(target, route => route.abort());
    await page.goto(send, { waitUntil: "commit" });
    const recovery = page.getByRole("region", { name: "OpenSquadron is still opening" });
    const reload = recovery.getByRole("button", { name: "Reload page" });
    await expect(reload).toBeVisible({ timeout: 10_000 });
    await expect(recovery).not.toContainText(/local-only|mint=|\/send|https?:/);
    await expect(page.getByTestId("s07-recipient")).toHaveCount(0);
    await page.unroute(target);
    await reload.focus();
    await expect(reload).toBeFocused();
    expect(documents).toBe(1);
    const url = page.url();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("s07-draft-stop")).toBeVisible({ timeout: 12_000 });
    await expect(page.getByTestId("s07-recipient")).toHaveCount(0);
    await expect(page.locator("#os-startup")).toHaveCount(0);
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(page.url()).toBe(url);
    expect(documents).toBe(2);
    await page.goto(send.replace(/#.*/, ""), { waitUntil: "commit" });
    await expect(page.getByTestId("s07-recipient")).toBeVisible({ timeout: 12_000 });
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await expect(page.getByTestId("s07-draft-stop")).toHaveCount(0);
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
  });
}

test("a late successful import retires the hint without reloading @compact", async ({ page }) => {
  const delay = Promise.withResolvers<void>();
  await page.route(mount, async route => {
    await delay.promise;
    await route.continue();
  });
  let documents = 0;
  page.on("request", req => { if (req.resourceType() === "document") documents++; });
  try {
    await page.goto("/", { waitUntil: "commit" });
    const panel = page.locator("#os-startup");
    await expect(panel).toBeAttached();
    await expect(panel).toBeHidden();
    await expect(panel.getByRole("button", { name: "Reload page" })).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByRole("button")).not.toBeFocused();
  } finally {
    delay.resolve();
  }
  await expect(page.getByTestId("landing-add")).toBeVisible({ timeout: 12_000 });
  await expect(page.locator("#os-startup")).toHaveCount(0);
  expect(documents).toBe(1);
});
