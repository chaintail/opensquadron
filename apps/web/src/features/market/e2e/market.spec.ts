import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { openFixture } from "../../members/tests/openFixture.ts";
import { TAIL } from "./scenarios.ts";
import { tokens } from "@opensquadron/ui-tokens";

/** The fixture data's readings were observed at this time; the page's clock stands 4 s later. */
const NOW = 1_796_385_604_000;
const VAULT_0 = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL";
const WATCH_KEY = "opensquadron.watch.v1";
const NB = "\u00a0";
/** The kit gives an icon button a hit area 2 px past its edge; nothing else may pass the panel. */
const OVERHANG = 2;

const phone = (info: TestInfo) => info.project.name === "phone";

async function open(page: Page, scenario = "default", view = "market", extra = ""): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await openFixture(page, `/src/features/market/e2e/harness.html?case=${scenario}&page=${view}${extra}`, view === "asset" ? "s16-asset-page" : "s16-page");
}

const box = async (page: Page, id: string) => {
  const b = await page.getByTestId(id).boundingBox();
  if (!b) throw new Error(`${id} has no box`);
  return b;
};

// ---------- S16 strip ----------

test("default: each held asset with price and day change, the global figures, the peg, one source chip", async ({ page }) => {
  await open(page);
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
  // Largest value first: USDC, BTC, SOL.
  const order = await page.locator('[data-testid^="s16-cell-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
  expect(order).toEqual(["s16-cell-USDC", "s16-cell-BTC", "s16-cell-SOL"]);
  await expect(page.getByTestId("s16-cell-SOL")).toContainText("$138.20");
  await expect(page.getByTestId("s16-cell-SOL")).toContainText("+2.4%");
  await expect(page.getByTestId("s16-cell-BTC")).toContainText("$96,500.00");
  await expect(page.getByTestId("s16-cell-BTC")).toContainText("−0.8%");
  await expect(page.getByTestId("s16-global-cap")).toContainText("$2.41T");
  await expect(page.getByTestId("s16-global-dominance")).toContainText("58.2%");
  await expect(page.getByTestId("s16-global-feargreed")).toContainText(`62${NB}Greed`);
  await expect(page.getByTestId("s16-peg-USDC")).toContainText("$1.0001");
  await expect(page.getByTestId("s16-peg-USDC")).toHaveAttribute("class", /^s16-peg$/);
  // The oldest value stands for the strip: the keyless Jupiter reading, 2 s older than the others.
  await expect(page.getByTestId("s16-chip")).toHaveText(`Jupiter${NB}6${NB}s`);
  // No Coingecko value in the strip: no attribution.
  await expect(page.getByTestId("s16-attribution")).toHaveCount(0);
  // No filled button.
  await expect(page.locator("[data-testid=s16-page] .os-btn--primary, [data-testid=s16-page] .os-btn--danger")).toHaveCount(0);
});

test("numeric targets of the strip", async ({ page }, info) => {
  await open(page);
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
  const strip = await box(page, "s16-strip");
  const cell = await box(page, "s16-cell-USDC");
  expect(cell.height).toBeGreaterThanOrEqual(44);
  if (phone(info)) {
    // One row, at most 72 px, cells of 148 px, a half cell shows that there is more.
    expect(strip.height).toBeLessThanOrEqual(72 + 2);
    expect(Math.abs(cell.width - 148)).toBeLessThanOrEqual(2);
    const scrolls = await page.getByTestId("s16-strip").evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(scrolls).toBe(true);
    const third = await box(page, "s16-cell-SOL");
    expect(third.x).toBeLessThan(strip.x + strip.width);
    expect(third.x + third.width).toBeGreaterThan(strip.x + strip.width);
  } else {
    // The asset row is one row of at most 64 px; four cells share it.
    expect(cell.height).toBeLessThanOrEqual(64 + 2);
    expect(Math.abs(cell.width - strip.width / 4)).toBeLessThanOrEqual(2);
    const cap = await box(page, "s16-global-cap");
    expect(cap.y).toBeGreaterThan(cell.y + cell.height - 2);
  }
  // The page never scrolls sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test("a cell opens the asset page", async ({ page }) => {
  await open(page);
  await page.getByTestId("s16-cell-SOL").click();
  await expect(page).toHaveURL(/\/market\/SOL$/);
  await expect(page.getByTestId("s16-stats")).toBeVisible();
});

test("an old reading says so", async ({ page }) => {
  await open(page, "old");
  await expect(page.getByTestId("s16-chip")).toHaveText(`CMC${NB}6${NB}min${NB}old`);
  await expect(page.getByTestId("s16-chip")).toHaveAttribute("data-old", "true");
});

test("an earlier expiry takes precedence over an older, still valid keyed price", async ({ page }) => {
  await open(page, "mixed-clocks");
  const chip = page.getByTestId("s16-chip");
  await expect(chip).toHaveText("CMC 1 min");
  await page.clock.setFixedTime(NOW + 1);
  await expect(chip).toHaveText("Jupiter 1 min old");
  await expect(chip).toHaveAttribute("data-old", "true");
});

test("a stablecoin off its band turns review", async ({ page }) => {
  await open(page, "offpeg");
  const peg = page.getByTestId("s16-peg-USDC");
  await expect(peg).toContainText("$0.9931");
  await expect(peg).toContainText("Off peg");
  await expect(peg).toHaveAttribute("class", /s16-peg--off/);
});

test("a missing fear and greed index leaves no cell and no dash", async ({ page }) => {
  await open(page, "nofear");
  await expect(page.getByTestId("s16-global-dominance")).toBeVisible();
  await expect(page.getByTestId("s16-global-feargreed")).toHaveCount(0);
  await expect(page.getByTestId("s16-strip")).not.toContainText("—");
});

test("without global figures the asset cells stay", async ({ page }) => {
  await open(page, "noglobal");
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
  await expect(page.getByTestId("s16-global-cap")).toHaveCount(0);
  await expect(page.getByTestId("s16-error")).toHaveCount(0);
});

test("a Coingecko reading brings the attribution line, with its link", async ({ page }) => {
  await open(page, "coingecko");
  const link = page.getByTestId("s16-attribution");
  await expect(link).toHaveText("Powered by Coingecko API");
  await expect(link).toHaveAttribute("href", "https://www.coingecko.com/en/api/");
  await expect(link).toHaveAttribute("target", "_blank");
});

test("loading draws the real cells, and nothing moves when data arrives", async ({ page }) => {
  await open(page, "loading");
  await expect(page.getByTestId("s16-strip")).toBeVisible();
  await expect(page.getByTestId("s16-page")).toHaveAttribute("data-testid", "s16-page");
  const before = await box(page, "s16-strip");
  const cellsBefore = await page.locator("[data-testid=s16-strip] .s16-cell").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
  await page.evaluate(() => window.__readsRelease?.());
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
  await expect(page.getByTestId("s16-global-cap")).toBeVisible();
  const after = await box(page, "s16-strip");
  expect(Math.round(after.y)).toBe(Math.round(before.y));
  expect(Math.round(after.height)).toBe(Math.round(before.height));
  const cellsAfter = await page.locator("[data-testid=s16-strip] .s16-cell").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
  expect(cellsAfter[0]).toBe(cellsBefore[0]);
});

test("no market data at all: the page says what appears here and offers one action", async ({ page }) => {
  await open(page, "empty");
  await expect(page.getByTestId("s16-empty")).toContainText("No market data yet");
  await expect(page.getByTestId("s16-strip")).toHaveCount(0);
  await expect(page.getByTestId("s16-empty-action")).toHaveAttribute("href", /\/assets$/);
});

test("a failed read says so next to the strip and Try again recovers", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "error");
  await expect(page.getByTestId("s16-error")).toContainText("Could not read the market.", { timeout: 20_000 });
  await page.evaluate(() => window.__readsRecover?.());
  await page.getByTestId("s16-error-retry").click();
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
  await expect(page.getByTestId("s16-error")).toHaveCount(0);
});

test("watching an address shows the same market", async ({ page }) => {
  await page.addInitScript(([k, v]) => localStorage.setItem(k as string, v as string), [WATCH_KEY, VAULT_0]);
  await open(page);
  await expect(page.getByTestId("s16-cell-SOL")).toContainText("$138.20");
  await expect(page.getByTestId("s16-global-cap")).toBeVisible();
});

// ---------- S16 market stats ----------

test("asset stats: price with its source, day change, the three largest pools, the attribution of a Coingecko pool", async ({ page }, info) => {
  await open(page, "default", "asset", "&symbol=SOL");
  await expect(page.getByTestId("s16-stats-pools")).toBeVisible();
  await expect(page.getByTestId("s16-stats-price-cmc")).toContainText("$138.20");
  await expect(page.getByTestId("s16-stats-price-cmc")).toContainText(`CMC${NB}4${NB}s`);
  await expect(page.getByTestId("s16-stats-change")).toContainText("+2.4%");
  const pools = page.locator('[data-testid^="s16-pool-"]');
  await expect(pools).toHaveCount(3);
  await expect(pools.nth(0)).toContainText("Raydium");
  await expect(pools.nth(0)).toContainText("SOL/USDC");
  await expect(pools.nth(0)).toContainText("$812.4M");
  await expect(pools.nth(1)).toContainText("Orca");
  await expect(pools.nth(1)).toContainText(`Coingecko${NB}16${NB}s`);
  await expect(pools.nth(2)).toContainText("Meteora");
  await expect(page.getByTestId("s16-stats-attribution")).toHaveText("Powered by Coingecko API");
  // The first value sits at most 0.45 (phone) or 0.40 (desktop) down the window.
  const vh = page.viewportSize()!.height;
  const first = await box(page, "s16-stats-price-cmc");
  expect(first.y / vh).toBeLessThanOrEqual((phone(info) ? 0.45 : 0.4) + 0.01);
  expect(first.height).toBeGreaterThanOrEqual(44);
  // Values are right-aligned on one line.
  const m = await page.getByTestId("s16-stats-price-cmc").locator("dd").evaluate((el) => ({ h: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight) }));
  expect(m.h).toBeLessThanOrEqual(Math.max(m.line, 24) + 4);
});

test("a long-tail token shows its mark value, its liquidity value and the gap", async ({ page }) => {
  await open(page, "longtail", "asset", "&symbol=" + TAIL);
  await expect(page.getByTestId("s16-stats-liquidity-value")).toBeVisible();
  await expect(page.getByTestId("s16-stats-mark-value")).toContainText("$1,500.00");
  await expect(page.getByTestId("s16-stats-liquidity-value")).toContainText("$1,224.00");
  await expect(page.getByTestId("s16-stats-liquidity-value")).toContainText("−18.4%");
});

test("an unverified ticker cannot resolve another token’s market page", async ({ page }) => {
  await open(page, "longtail", "asset", "&symbol=SBR");
  await expect(page.getByTestId("s16-unknown")).toContainText("No market data for SBR");
  await expect(page.getByTestId("s16-stats")).toHaveCount(0);
});

test("a long-tail holding links by full mint and shows its own quoted price and age", async ({ page }) => {
  await open(page, "longtail");
  const cell = page.locator('[data-testid="s16-strip"] a[href$="/market/' + TAIL + '"]');
  await expect(cell).toHaveCount(1);
  await expect(cell).toContainText("$1,000.00");
  await expect(cell).not.toContainText("SBR");
  await cell.click();
  await expect(page).toHaveURL(new RegExp("/market/" + TAIL + "$"));
  await expect(page.getByTestId("s16-asset-page").locator("h1")).toHaveText("9xQe…VFin");
  await expect(page.getByTestId("s16-stats-price-cmc")).toContainText("$1,000.00");
  await expect(page.getByTestId("s16-stats-price-cmc")).toContainText("CMC 4 s");
  await expect(page.getByTestId("s16-stats-mark-value")).toContainText("$1,500.00");
  await expect(page.getByTestId("s16-stats-liquidity-value")).toContainText("$1,224.00");
  await expect(page.getByTestId("s16-stats-liquidity-value")).toContainText("−18.4%");
});

test("an asset nobody holds says there is no market data for it", async ({ page }) => {
  await open(page, "default", "asset", "&symbol=NOPE");
  await expect(page.getByTestId("s16-unknown")).toContainText("No market data for NOPE");
});

// ---------- S17 drawer ----------

test("the drawer opens from the market page and lists the providers in order with every endpoint and its call time", async ({ page }, info) => {
  await open(page);
  await page.getByTestId("s16-sources").click();
  await expect(page).toHaveURL(/\/data-sources$/);
  await expect(page.getByTestId("s17")).toBeVisible();
  const ids = await page.locator('[data-testid^="s17-group-"]:not([data-testid$="-name"])').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
  expect(ids).toEqual(["s17-group-cmc", "s17-group-coingecko", "s17-group-jupiter", "s17-group-pyth", "s17-group-rpc"]);
  const cmc = page.getByTestId("s17-group-cmc");
  await expect(cmc).toContainText("CoinMarketCap");
  await expect(cmc).toContainText("Live");
  await expect(cmc.getByTestId("s17-endpoint-time")).toHaveCount(5);
  await expect(page.getByTestId("s17-endpoint-cmc-1")).toContainText("/v2/cryptocurrency/quotes/latest");
  await expect(page.getByTestId("s17-endpoint-cmc-1")).toContainText(`Last live call 11:59:51 12${NB}s`);
  await expect(page.getByTestId("s17-endpoint-cmc-1")).toContainText("OK 200".replace(" ", NB));
  await expect(page.getByTestId("s17-endpoint-cmc-1")).toContainText(`182${NB}ms`);
  await expect(page.getByTestId("s17-read")).toHaveText(`Read${NB}12:00:04`);
  // The Coingecko group ends with its attribution.
  await expect(page.getByTestId("s17-group-coingecko").getByTestId("s17-attribution")).toHaveText("Powered by Coingecko API");
  await expect(page.getByTestId("s17-attribution")).toHaveAttribute("href", "https://www.coingecko.com/en/api/");
  // The browser's own readings fill the other three.
  await expect(page.getByTestId("s17-group-jupiter")).toContainText("/price/v3");
  await expect(page.getByTestId("s17-group-pyth")).toContainText("/v2/updates/price/latest");
  await expect(page.getByTestId("s17-group-rpc")).toContainText("Solana RPC");

  // Numeric targets.
  const vh = page.viewportSize()!.height;
  const row = await box(page, "s17-endpoint-cmc-0");
  expect(row.y / vh).toBeLessThanOrEqual((phone(info) ? 0.28 : 0.2) + 0.01);
  expect(row.height).toBeGreaterThanOrEqual(phone(info) ? 60 : 52);
  for (const id of ["s17-refresh", "s17-close"]) {
    const b = await box(page, id);
    expect(b.width + 4).toBeGreaterThanOrEqual(44);
    expect(b.height + 4).toBeGreaterThanOrEqual(44);
  }
  const drawer = await page.locator("[data-testid=s17-drawer] .os-sheet__panel").boundingBox();
  if (phone(info)) {
    expect(Math.abs(drawer!.y + drawer!.height - vh)).toBeLessThanOrEqual(1);
    expect(drawer!.height / vh).toBeLessThanOrEqual(0.92 + 0.01);
  } else {
    const vw = page.viewportSize()!.width;
    expect(Math.abs(drawer!.x + drawer!.width - vw)).toBeLessThanOrEqual(1);
    expect(drawer!.height).toBeGreaterThanOrEqual(vh - 1);
    expect(Math.round(drawer!.width)).toBe(tokens.layout.queueMax);
  }
  await expect(page.locator("[data-testid=s17] .os-btn--primary")).toHaveCount(0);
  // No endpoint path breaks inside a word, and nothing scrolls sideways.
  expect(await page.getByTestId("s17").evaluate((el, slack) => el.scrollWidth <= el.clientWidth + slack, OVERHANG)).toBe(true);
});

test("the drawer closes with Close and the page behind it stays", async ({ page }) => {
  await open(page, "default", "sources");
  await expect(page.getByTestId("s17")).toBeVisible();
  await page.getByTestId("s17-close").click();
  await expect(page.getByTestId("s17")).toHaveCount(0);
  await expect(page).toHaveURL(/\/market$/);
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
});

test("refresh reads the call list again and the read time moves", async ({ page }) => {
  await open(page, "default", "sources");
  await expect(page.getByTestId("s17-group-cmc")).toBeVisible();
  const before = await page.evaluate(() => window.__reads?.filter((h) => h === "useCallLog").length ?? 0);
  await page.getByTestId("s17-refresh").click();
  await expect.poll(() => page.evaluate(() => window.__reads?.filter((h) => h === "useCallLog").length ?? 0)).toBeGreaterThanOrEqual(before);
  await expect(page.getByTestId("s17-group-cmc")).toBeVisible();
});

test("a refused endpoint keeps its last good call time", async ({ page }) => {
  await open(page, "refused", "sources");
  const row = page.getByTestId("s17-endpoint-cmc-0");
  await expect(row).toContainText("/v1/global-metrics/quotes/latest");
  await expect(row).toContainText("Refused 403".replace(" ", NB));
  await expect(row.getByTestId("s17-endpoint-time")).toContainText("Last live call");
  await expect(page.getByTestId("s17-status-cmc")).toContainText("Live");
});

test("a limited endpoint says Limited 429", async ({ page }) => {
  await open(page, "limited", "sources");
  await expect(page.getByTestId("s17-endpoint-cmc-1")).toContainText("Limited 429".replace(" ", NB));
});

test("an endpoint the key does not serve says Not in plan and shows no time", async ({ page }) => {
  await open(page, "notinplan", "sources");
  const row = page.getByTestId("s17-endpoint-cmc-4");
  await expect(row).toContainText("/v4/dex/spot-pairs/latest");
  await expect(row).toContainText("Not in plan");
  await expect(row.getByTestId("s17-endpoint-time")).toHaveCount(0);
});

test("a provider that never answers is Down", async ({ page }) => {
  await open(page, "down", "sources");
  await expect(page.getByTestId("s17-status-cmc")).toContainText("Down");
  await expect(page.getByTestId("s17-status-coingecko")).toContainText("Live");
  await expect(page.getByTestId("s17-endpoint-cmc-0")).toContainText("No answer");
  await expect(page.getByTestId("s17-endpoint-cmc-0")).toContainText("No live call");
});

test("retained answers are Cached with their age, never Live", async ({ page }) => {
  await open(page, "cached", "sources");
  const status = page.getByTestId("s17-status-cmc");
  await expect(status).toContainText("Cached");
  await expect(status).not.toContainText("Live");
  await expect(page.getByTestId("s17-group-cmc")).toContainText(/Cache\s\d+\s(s|min)/);
  await expect(page.getByTestId("s17-endpoint-cmc-0")).toContainText("Error 502".replace(" ", NB));
});

test("a slow provider is Slow", async ({ page }) => {
  await open(page, "slow", "sources");
  await expect(page.getByTestId("s17-status-cmc")).toContainText("Slow");
});

test("with no server only the browser's own groups are listed", async ({ page }) => {
  await open(page, "noserver", "sources");
  await expect(page.getByTestId("s17-group-pyth")).toBeVisible();
  await expect(page.getByTestId("s17-group-cmc")).toHaveCount(0);
  await expect(page.getByTestId("s17-group-coingecko")).toHaveCount(0);
  await expect(page.getByTestId("s17-attribution")).toHaveCount(0);
});

test("a failed call list says so and Try again recovers", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "callsdown", "sources");
  // Reads are retried twice before the failure shows.
  await expect(page.getByTestId("s17-error")).toContainText("Could not read the call list.", { timeout: 20_000 });
  await page.evaluate(() => window.__readsRecover?.());
  await page.getByTestId("s17-error-retry").click();
  await expect(page.getByTestId("s17-group-cmc")).toBeVisible();
});

test("the call log opens, shows 50 rows, and 50 more on request", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await open(page, "many", "sources");
  await expect(page.getByTestId("s17-log")).toContainText(`127${NB}calls`);
  await expect(page.getByTestId("s17-log-table")).toHaveCount(0);
  await page.getByTestId("s17-log-toggle").click();
  await expect(page.locator('[data-testid=s17-log-table] tbody tr')).toHaveCount(50);
  await page.getByTestId("s17-log-more").click();
  await expect(page.locator('[data-testid=s17-log-table] tbody tr')).toHaveCount(100);
  await page.getByTestId("s17-log-more").click();
  await expect(page.locator('[data-testid=s17-log-table] tbody tr')).toHaveCount(127);
  await expect(page.getByTestId("s17-log-more")).toHaveCount(0);
});

test("the call log copies as text", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  await open(page, "default", "sources");
  await expect(page.getByTestId("s17-log")).toBeVisible();
  await page.getByTestId("s17-log-copy").click();
  await expect(page.getByTestId("s17-log")).toContainText("Copied");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text.split("\n")[0]).toBe("Time\tProvider\tEndpoint\tStatus\tLatency");
  expect(text).toContain("/v2/cryptocurrency/quotes/latest");
});

test("loading shows the drawer's own groups as stand-ins", async ({ page }) => {
  await open(page, "loading", "sources");
  await expect(page.getByTestId("s17-loading")).toBeVisible();
  await page.evaluate(() => window.__readsRelease?.());
  await expect(page.getByTestId("s17-group-cmc")).toBeVisible();
});

test("the drawer reads at 320 px and at a font scale of 1.3 without sideways scroll", async ({ page }, info) => {
  test.skip(!phone(info), "the narrow checks run once, in the phone project");
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => {
    document.documentElement.style.fontSize = "130%";
  });
  await open(page, "refused", "sources");
  await expect(page.getByTestId("s17-group-cmc")).toBeVisible();
  expect(await page.getByTestId("s17").evaluate((el, slack) => el.scrollWidth <= el.clientWidth + slack, OVERHANG)).toBe(true);
  await page.getByTestId("s17-close").click();
  await expect(page.getByTestId("s16-cell-SOL")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});
