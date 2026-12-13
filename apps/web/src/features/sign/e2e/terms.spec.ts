import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.context().route("**/*", r => new URL(r.request().url()).hostname === "127.0.0.1" ? r.continue() : r.abort());
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function open(page: Page, name: string) {
  await page.goto("/src/features/sign/e2e/terms.html?case=" + name);
  const strip = page.getByTestId("sign-strip");
  await expect(strip).toBeVisible();
  await unclipped(page, ".os-strip__title, .sg-term");
  const active = page.getByRole("button", { name: "Open review" });
  await active.focus();
  await active.press("Enter");
  await expect(page.getByTestId("s11")).toBeVisible();
  return { strip, sheet: page.getByTestId("s11"), rows: page.getByTestId("s11-rows"), actions: page.getByTestId("s11-actions") };
}

async function unclipped(page: Page, selector: string) {
  const bad = await page.locator(selector).evaluateAll(nodes => nodes.filter(node => {
    const box = node.getBoundingClientRect();
    return !box.width || box.left < -1 || box.right > innerWidth + 1 ||
      node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1;
  }).map(node => [node.className || node.tagName, node.scrollWidth, node.clientWidth, node.scrollHeight, node.clientHeight]));
  expect(bad).toEqual([]);
}

test("order summary preserves exact collateral, size and notional in both views", async ({ page }) => {
  const { strip, rows, actions } = await open(page, "large");
  for (const view of [strip, rows]) {
    await expect(view).toContainText("Position size");
    await expect(view).toContainText("Position notional");
    await expect(view).toContainText("Order collateral");
    const text = (await view.textContent())!.replaceAll(",", "");
    expect(text).toContain("18446744073.709551615");
    expect(text.match(/18446744073709\.551615/g)).toHaveLength(2);
    expect(text).not.toContain("untrusted");
  }
  await expect(actions).toContainText("Position size");
  await unclipped(page, ".sg-kvl dt, .sg-kvl dd, .sg-act__lines");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s11")).not.toBeVisible();
});

test("two position orders and mixed operations keep every action and omit a first-only amount", async ({ page }) => {
  for (const name of ["double", "mixed"]) {
    const { strip, sheet, rows, actions } = await open(page, name);
    const title = name === "double" ? "2 position orders" : "1 position order and other actions";
    await expect(strip).toContainText(title);
    await expect(sheet).toContainText(title);
    for (const view of [strip, rows]) await expect(view).not.toContainText("14.97");
    await expect(actions).toContainText("14.97 USD");
    await expect(actions).toContainText("5 USDC");
    await expect(actions.locator(".sg-act")).toHaveCount(name === "double" ? 2 : 3);
    if (name === "double") {
      await expect(actions).toContainText("7.000001 USDC");
      await expect(actions).toContainText("17.123456 USD");
    } else await expect(actions).toContainText("59.000001 USDC");
    await unclipped(page, ".sg-kvl dt, .sg-kvl dd, .sg-act__lines");
  }
});

test("swap and single collateral terms stay distinct from repeated funding steps", async ({ page }) => {
  const { rows, strip } = await open(page, "swap");
  for (const view of [rows, strip]) {
    await expect(view).toContainText(/Sell\s*1\.000000001\s+SOL/);
    await expect(view).toContainText(/Minimum received\s*59\.000001\s+USDC/);
  }
  await expect((await open(page, "funding")).rows).toContainText(/Collateral deposit\s*3\.000001\s+USDC/);
  const pair = await open(page, "deposit");
  await expect(pair.strip).toContainText("2 collateral instructions");
  await expect(pair.rows).not.toContainText("3.000001");
  await expect(pair.actions).toContainText("same collateral");
  await expect(pair.actions.locator(".sg-act").filter({ hasText: "3.000001" })).toHaveCount(2);
});

test("only comparable payments show a transfer total, with repeat warnings retained", async ({ page }) => {
  const { rows, strip, actions } = await open(page, "pay");
  for (const view of [rows, strip]) await expect(view).toContainText(/Transfer total\s*3\.000000001\s+SOL/);
  await expect(actions).toContainText("appears more than once");
  const varied = await open(page, "varied");
  await expect(varied.actions).toContainText("different tokens");
  await expect(varied.rows).not.toContainText("Transfer total");
  await expect(varied.strip).not.toContainText("1.000000001");
});

test("unknown and batch reviews never imply a single position, and recorded configs do not inherit an agent badge", async ({ page }) => {
  const unknown = await open(page, "unknown");
  await expect(unknown.rows).not.toContainText("14.97");
  await expect(unknown.actions.locator(".sg-act")).toHaveCount(2);
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  const batch = await open(page, "batch");
  await expect(batch.strip).toContainText("Review batch items");
  await expect(batch.sheet).toContainText("Review batch items");
  await expect(batch.sheet).not.toContainText("14.97");
  await expect(batch.strip).toContainText("Current agent name");
  await page.goto("/src/features/sign/e2e/terms.html?case=record");
  await expect(page.getByTestId("sign-strip")).toContainText("Executed");
  await expect(page.getByTestId("sign-strip")).not.toContainText("Current agent name");
});

test("a keeper request result does not infer a fill for either order", async ({ page }) => {
  const { sheet } = await open(page, "result");
  await expect(page.getByTestId("s11-result")).toContainText("2 position orders");
  await expect(sheet).toContainText("Order outcomes are unverified");
  await expect(page.getByTestId("s11-signature")).toBeVisible();
  await expect(sheet).not.toContainText(/Filled|14\.97/);
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
});
