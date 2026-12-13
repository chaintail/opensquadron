import { expect, test, type Page } from "@playwright/test";
import { detailPath, injectWatch, KEYS, PINNED_NOW, urlFor, type Scenario } from "./support.ts";

async function open(page: Page, scenario: Scenario, index = "6") {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  await page.clock.install({ time: PINNED_NOW });
  await page.addInitScript(injectWatch, KEYS.controller);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (v: string) => { document.documentElement.dataset.copied = v; },
    } });
  });
  await page.goto(urlFor(scenario, detailPath(index)));
  const panel = page.getByTestId("s10-panel-venue");
  await expect(panel).toBeVisible();
  await expect(panel).not.toContainText("Expected fill");
  return panel;
}

async function dimensions(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  expect(await page.getByTestId("s10-panel-venue").evaluate(el => [
    document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth,
    ...Array.from(el.querySelectorAll("dd,dt,.os-key__text,.os-meter__val"), t => t.scrollWidth - t.clientWidth),
  ].filter(x => x > 1))).toEqual([]);
}

test("mark ages and expires on the open page, with the independently decoded terms intact", async ({ page }) => {
  const panel = await open(page, "default");
  const mark = page.getByTestId("s10-reference-mark");
  await expect(mark).toHaveText("$138.20");
  await expect(panel).toContainText("Reference mark");
  await expect(panel).toContainText("If filled");
  await expect(panel).toContainText("$205.30");
  await expect(page.getByTestId("s10-exposure-after")).toHaveAttribute("data-value", "5.18");
  await expect(page.getByTestId("s10-amount")).toHaveText("$241.85 notional");
  await dimensions(page);
  const source = page.getByTestId("s10-fill-source");
  const before = await source.innerText();
  await page.clock.fastForward(5_000);
  await expect(source).not.toHaveText(before);
  await page.clock.fastForward(52_000);
  await expect(source).toContainText("old");
  await expect(mark).toHaveText("Unavailable");
  await expect(panel).toContainText("out of date");
  await expect(panel).not.toContainText("$138.20");
  await expect(panel).not.toContainText("$205.30");
  await expect(page.getByTestId("s10-exposure-after")).toHaveCount(0);
  await expect(panel).toContainText("$241.85");
  await expect(panel).toContainText("$139.60");
  await dimensions(page);
});

test("two orders retain exact units, direction and keyboard-accessible account identities", async ({ page }) => {
  const panel = await open(page, "twoOrders");
  await expect(page.getByTestId("s10-title")).toHaveText("2 position orders");
  await expect(page.getByTestId("s10-amount")).toContainText(/2 orders.*SOL.*BTC/);
  const terms = panel.getByTestId("s10-venue-term");
  await expect(terms).toHaveCount(2);
  await expect(terms.first()).toHaveAccessibleName(/Open short.*SOL.*Jupiter/);
  await expect(terms.last()).toHaveAccessibleName(/Open long.*BTC.*Jupiter/);
  await expect(terms.first()).toContainText(/\$14\.97.*5\.00\sUSDC/);
  await expect(terms.last()).toContainText(/\$17\.123456.*7\.000001\sUSDC.*\$100,?000\.125/);
  await expect(panel.getByTestId("s10-exposure-unavailable")).toBeVisible();
  await expect(page.getByTestId("s10-exposure-before")).toHaveCount(0);
  await expect(page.getByTestId("s10-changes")).toHaveCount(0);
  const copy = terms.last().getByRole("button", { name: "Copy", exact: true });
  await copy.focus();
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-copied", "F9PGnia8qJ8qpNBHrGeQbJ5pSu9rPJvuHr4TovmtnwRW");
  await dimensions(page);
});

for (const scenario of ["repeatedLeg", "lateReading"] as const) {
  test(scenario + " withholds projected and liquidation values", async ({ page }) => {
    const panel = await open(page, scenario);
    await expect(panel.getByTestId("s10-exposure-unavailable")).toContainText(scenario === "lateReading" ? "invalid time" : "one position");
    await expect(panel).not.toContainText("liquidation");
    await expect(panel.getByTestId("s10-exposure-before")).toHaveCount(0);
    await expect(panel).toContainText("$241.85");
    await expect(panel).toContainText("$139.60");
  });
}

for (const [scenario, index] of [["closedOrder", "6"], ["default", "4"]] as const) {
  test("record " + index + " never uses current market, liquidation or exposure", async ({ page }) => {
    const panel = await open(page, scenario, index);
    await expect(page.getByRole("heading", { name: "Recorded venue terms" })).toBeVisible();
    await expect(panel).not.toContainText(/liquidation|Reference mark|exposure/i);
    if (index === "4") await expect(panel).toContainText("Check the venue for the actual fill");
    else await expect(panel.getByTestId("s10-venue-term")).toHaveCount(2);
    await dimensions(page);
  });
}
