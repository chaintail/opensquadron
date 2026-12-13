/**
 * S05 Overview acceptance at 1280 x 800 and 390 x 844 on the offline data set.
 * Verify visual hierarchy, permissions, routes, keyboard navigation and degraded reads.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";

const HARNESS = "/src/features/overview/tests/harness.html";
const MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";

type Box = { x: number; y: number; width: number; height: number };

const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= tokens.layout.desktopMin;

async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

test.beforeEach(async ({ page }) => {
  await page.route(/^https?:\/\/(?!localhost:)/, (route) => route.abort());
});

/** Opens a state and waits for the data, the wallet and the fonts. */
async function open(page: Page, state: string): Promise<void> {
  await page.goto(`${HARNESS}?state=${state}`);
  await expect(page.getByTestId("s05")).toBeVisible();
  if (state !== "loading") {
    await expect(page.locator(".s05-hero")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".s05-needs")).not.toHaveAttribute("aria-busy", "true");
  }
  if (["default", "many", "cached", "long", "partial", "health", "known-spend"].includes(state)) await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** True when the element's text sits on one line of its own font. */
async function oneLine(l: Locator): Promise<boolean> {
  return l.evaluate((el) => {
    const cs = getComputedStyle(el);
    const lh = cs.lineHeight === "normal" ? parseFloat(cs.fontSize) * 1.2 : parseFloat(cs.lineHeight);
    return el.getBoundingClientRect().height < lh * 1.5 && el.scrollWidth <= Math.ceil(el.getBoundingClientRect().width) + 1;
  });
}

async function noSideScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

async function tabBarTop(page: Page, vh: number): Promise<number> {
  const bar = page.locator("nav[aria-label=Main]").last();
  if (!(await bar.isVisible())) return vh;
  return (await box(bar)).y;
}

test("numeric targets of the default state", async ({ page }) => {
  await open(page, "default");
  const { width: vw, height: vh } = page.viewportSize()!;
  const desk = isDesktop(page);

  const nav = page.getByTestId("s05-nav");
  await expect(nav).toHaveAttribute("aria-label", "$16,587.43");
  const navBox = await box(nav);
  expect(navBox.y / vh, "NAV top edge").toBeLessThanOrEqual((desk ? 0.22 : 0.16) + 0.01);
  expect(await oneLine(nav), "NAV on one line").toBe(true);

  const first = page.getByTestId("s05-needs-row-0");
  const firstBox = await box(first);
  expect(firstBox.y / vh, "first strip top edge").toBeLessThanOrEqual((desk ? 0.3 : 0.5) + 0.01);
  expect(firstBox.y + firstBox.height, "first strip fully visible").toBeLessThanOrEqual(await tabBarTop(page, vh));
  for (const row of await page.locator("[data-testid^=s05-needs-row-]:visible").all()) {
    expect((await box(row)).height, "strip hit target").toBeGreaterThanOrEqual(44);
  }

  const actions = page.getByRole("navigation", { name: "Vault actions" });
  await expect(actions.getByRole("link", { name: "Send" })).toHaveAttribute("href", `/s/${MULTISIG}/send`);
  await expect(actions.getByRole("button", { name: "Receive" })).toBeVisible();
  await expect(actions.getByRole("link", { name: "Members" })).toHaveAttribute("href", `/s/${MULTISIG}/members`);
  await expect(page.getByTestId("s05-assets")).toHaveAttribute("href", `/s/${MULTISIG}/assets?vault=all`);
  await expect(page.getByTestId("s05")).not.toContainText("SOL $138.20");

  const main = await box(page.locator("main"));
  const lead = await box(page.locator(desk ? ".s05-cover" : ".s05-hero"));
  const gutter = desk ? tokens.layout.gutterDesktop : tokens.layout.gutterPhone;
  expect(Math.abs(lead.x - main.x - gutter), "page side padding").toBeLessThanOrEqual(2);

  if (vw >= tokens.layout.desktopMin) {
    const left = await box(page.locator(".s05-cover"));
    const right = await box(page.locator(".s05-needs"));
    const share = left.width / (left.width + right.width);
    expect(share, "the balance gets the wider column").toBeGreaterThan(0.5);
    expect(share, "there is room to review proposals").toBeLessThan(0.63);
    expect(Math.abs(right.x - (left.x + left.width) - tokens.layout.columnGap), "column gap").toBeLessThanOrEqual(2);
  }

  const cells = page.locator("[data-testid^=s05-metric-]");
  await expect(cells).toHaveCount(4);
  const xs = new Set<number>();
  const ys = new Set<number>();
  for (const cell of await cells.all()) {
    const b = await box(cell);
    xs.add(Math.round(b.x));
    ys.add(Math.round(b.y));
    expect(await oneLine(cell.locator(".s05-metric__value")), "metric value on one line").toBe(true);
  }
  expect([xs.size, ys.size], "pairs of legible figures").toEqual([2, 2]);
  await expect(page.getByTestId("s05-metric-reserves")).toContainText("$15,230.00");
  await expect(page.getByTestId("s05-metric-runway")).toContainText(/7\.6\smonths/);
  await expect(page.getByTestId("s05-metric-net-sol")).toContainText(/3\.4300\sSOL/);
  await expect(page.getByTestId("s05-metric-threshold")).toContainText("2 of 3");

  const needsHead = page.locator("#s05-needs-title");
  expect(await needsHead.evaluate((el) => getComputedStyle(el).fontSize), "Needs you heading size").toBe(`${tokens.type.heading.size}px`);
  await expect(needsHead.locator(".os-sh__cnt")).toHaveText("3");

  const smallControls = await page.evaluate((min) => {
    const root = document.querySelector("[data-testid=s05]");
    if (!root) return [];
    const bad: string[] = [];
    for (const el of root.querySelectorAll("button, a[href]")) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || cs.display === "none") continue;
      if (el.closest("[aria-hidden='true']")) continue;
      if (r.height < min - 1) bad.push(`${el.textContent?.trim() ?? el.tagName} (${Math.round(r.width)}x${Math.round(r.height)})`);
    }
    return bad;
  }, tokens.layout.touchTargetIos);
  expect(smallControls, "interactive controls meet minimum touch height").toEqual([]);

  await expect(page.getByTestId("s05-day-change")).toContainText("−1.26%");
  await expect(page.getByTestId("s05-day-change")).toContainText("−$212.40 today");
  await expect(page.getByTestId("s05-source")).toHaveText(/^Pyth\s\d+\ss$/);
  await expect(page.getByTestId("s05-alloc")).toContainText("94.2%");
  await expect(page.getByTestId("s05-needs-row-0")).toHaveAttribute("data-state", "flagged");
  await expect(page.getByTestId("s05-needs-row-1")).toHaveAttribute("data-state", "you");
  await expect(page.getByTestId("s05-needs-row-2")).toHaveAttribute("data-state", "ready");
  await expect(page.getByText("3 in proposals")).toHaveCount(0);
  await expect(page.getByTestId("s05-needs-row-0")).toContainText("Vault ownership changes");
  await expect(page.getByTestId("s05-needs-row-0")).not.toContainText("Review & vote");
  await expect(page.getByTestId("s05-needs-row-1")).toContainText("Review & vote");
  await expect(page.getByTestId("s05-needs-row-1")).toContainText("$241.85 notional");
  const firstPosition = page.locator(".s05-pos").first();
  await expect(firstPosition).toContainText("$483.70 notional");
  await expect(firstPosition).toContainText("$250.00 collateral");
  await expect(page.getByTestId("price-warning")).toHaveCount(0);
  await expect(page.getByTestId("s05-needs-row-2")).toContainText("Review to execute");
  await expect(page.getByTestId("s05-all-proposals")).toHaveAttribute("href", `/s/${MULTISIG}/proposals?tab=active`);
  await expect(page.getByTestId("s05-positions").locator(".s05-pos")).toHaveCount(3);
  expect(await noSideScroll(page), "no sideways scroll").toBe(true);
});

test("strips shown before All proposals: 4 on desktop, 3 on phones", async ({ page }) => {
  await open(page, "many");
  await expect(page.locator("[data-testid^=s05-needs-row-]:visible")).toHaveCount(isDesktop(page) ? 4 : 3);
  await expect(page.locator("#s05-needs-title .os-sh__cnt")).toHaveText("6");
  await expect(page.getByTestId("s05-all-proposals")).toBeVisible();
});

test("loading is explicit and inert, with a stable balance position", async ({ page }) => {
  await open(page, "loading");
  await expect(page.locator(".s05-hero")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s05-needs-skeleton-0")).toBeVisible();
  await expect(page.getByText("Loading balances…")).toBeVisible();
  await expect(page.getByText("Loading proposals…")).toBeVisible();
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  const before = await box(page.locator(".s05-nav"));
  await page.evaluate(() => window.__s05.release());
  await expect(page.getByTestId("s05-needs-row-0")).toBeVisible();
  const after = await box(page.locator(".s05-nav"));
  expect([after.y, after.height]).toEqual([before.y, before.height]);
});

for (const state of ["mixed-clocks", "price-boundary"]) {
  test(`the valuation chip follows every contributing clock in ${state}`, async ({ page }) => {
    const now = 1_796_385_604_000;
    await page.clock.setFixedTime(now);
    await open(page, state);
    const chip = page.getByTestId("s05-source");
    const nav = page.getByTestId("s05-nav");
    const value = await nav.getAttribute("aria-label");
    await expect(chip).toHaveText(state === "mixed-clocks" ? "Pyth time invalid" : "Pyth 1 min");
    await page.clock.setFixedTime(now + 1);
    await expect(chip).toHaveText("Pyth 1 min old");
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeVisible();
    await expect(nav).toHaveAttribute("aria-label", value!);
    expect(await noSideScroll(page)).toBe(true);
  });
}

test("cached: the source chip shows the reading's age in the review colour", async ({ page }) => {
  await open(page, "cached");
  const chip = page.getByTestId("s05-source");
  await expect(chip).toHaveText(/^Pyth\s3\smin\sold$/);
  await expect(chip).toHaveClass(/os-src--old/);
  const updated = () => page.evaluate(() => window.__s05.client.getQueryCache().getAll().find((q) => q.queryKey[3] === "useOverview")!.state.dataUpdatedAt);
  const before = await updated();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.poll(updated).toBeGreaterThan(before);
  await expect(chip).toHaveClass(/os-src--old/);
});

test("no open proposals shows one link to history", async ({ page }) => {
  await open(page, "empty");
  await expect(page.getByTestId("s05-empty")).toContainText("No open proposals.");
  await expect(page.getByTestId("s05-needs").getByRole("link", { name: "View history" })).toHaveAttribute("href", `/s/${MULTISIG}/proposals?tab=history`);
  await expect(page.locator("[data-testid^=s05-needs-row-]")).toHaveCount(0);
});

for (const state of ["watch", "watch-key"]) {
  test(`${state} shows open proposals without prompting a vote or showing Send`, async ({ page }) => {
    await open(page, state);
    await expect(page.getByRole("heading", { name: "Open proposals" })).toBeVisible();
    await expect(page.getByTestId("s05-needs")).toContainText("Watching only");
    await expect(page.getByTestId("s05-send")).toHaveCount(0);
    await expect(page.getByTestId("s05-receive")).toBeVisible();
    await expect(page.locator("[data-testid^=s05-needs-row-][data-state=you]")).toHaveCount(0);
    await expect(page.getByTestId("s05-needs")).not.toContainText("Review to execute");
    await page.getByTestId("s05-needs").getByRole("button", { name: "Connect wallet" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  });
}

test("a connected nonmember can switch wallets, never sees personal votes or a proposal action", async ({ page }) => {
  await open(page, `default&wallet=${MULTISIG}`);
  const queue = page.getByTestId("s05-needs");
  await expect(queue).toContainText("This wallet isn’t a member");
  await expect(queue.getByRole("button", { name: "Switch wallet" })).toBeVisible();
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(queue).not.toContainText("Needs you");
});

test("a stale settings change stays blocked without a current agent label", async ({ page }) => {
  for (const name of ["former-config", "former-config-watch"]) {
    await open(page, name);
    const row = page.getByTestId("s05-needs-row-0");
    await expect(row).toContainText("Stale settings change");
    await expect(row).not.toContainText("Treasury agent");
    await expect(row).not.toHaveClass(/os-strip--agent/);
    await expect(row).toHaveAttribute("href", /proposals\/5\?tab=active$/);
  }
});

for (const state of ["blocked", "locked"]) {
  test(`${state} shows an honest review and no request to sign`, async ({ page }) => {
    await open(page, state);
    const queue = page.getByTestId("s05-needs");
    await expect(queue.getByRole("heading", { name: "For review" })).toBeVisible();
    await expect(queue).toContainText(state === "blocked" ? "Execution blocked" : "Check unlock");
    await expect(queue).not.toContainText("Review to execute");
    await expect(page.getByTestId("s05-needs-row-0")).toHaveAttribute("href", /proposals\/5\?tab=active$/);
    expect(await noSideScroll(page)).toBe(true);
  });
}

test("a failed refresh keeps values with a dated warning and a working retry", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => window.__s05.failNow());
  const row = page.getByTestId("s05-error");
  await expect(row).toBeVisible();
  await expect(row).toContainText("Couldn’t refresh this squadron");
  await expect(row).toContainText(/Showing saved balances from \d{2}:\d{2}\./);
  await expect(page.getByTestId("s05-needs")).toContainText("Saved proposals");
  await expect(page.getByTestId("s05-needs")).toContainText("Earlier simulation");
  await expect(page.getByTestId("s05-needs")).not.toContainText("Request simulated");
  await expect(page.getByTestId("s05-needs")).not.toContainText("Review to execute");
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await page.evaluate(() => window.__s05.recover());
  await row.getByRole("button", { name: "Try again" }).click();
  await expect(row).toBeHidden();
  await expect(page.getByTestId("s05-needs")).toContainText("Review to execute");
});

for (const state of ["unread", "rate", "retrying"]) {
  test(`${state} explains unavailable data, never displays an empty queue and recovers`, async ({ page }) => {
    await page.goto(`${HARNESS}?state=${state}`);
    const error = page.getByTestId("s05-error");
    await expect(error).toContainText(state === "unread" ? "Couldn’t load this squadron" : "The server is busy.");
    await expect(page.getByTestId("s05-empty")).toHaveCount(0);
    await expect(page.getByTestId("s05-needs")).toHaveCount(0);
    await expect(page.locator(".s05-hero")).toHaveCount(0);
    await page.evaluate(() => window.__s05.recover());
    if (state === "retrying") await expect(error.getByRole("button")).toHaveCount(0);
    else await error.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
    await expect(page.getByTestId("s05-needs-row-0")).toBeVisible();
    await expect(error).not.toBeVisible();
  });
}

test("long values: $12,480,915.27 on one line at this width and at 320 px", async ({ page }) => {
  await open(page, "long");
  const nav = page.getByTestId("s05-nav");
  await expect(nav).toHaveAttribute("aria-label", "$12,480,915.27");
  const widths = isDesktop(page) ? [page.viewportSize()!.width] : [390, 320];
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: 844 });
    await expect.poll(() => oneLine(nav), `NAV on one line at ${w}`).toBe(true);
    const n = await box(nav);
    const slot = await box(page.locator(".s05-nav"));
    expect(n.x + n.width, `NAV inside its line at ${w}`).toBeLessThanOrEqual(slot.x + slot.width + 0.5);
    for (const v of await page.locator(".s05-metric__value").all()) await expect.poll(() => oneLine(v), `${await v.textContent()} on one line at ${w}`).toBe(true);
    expect(await noSideScroll(page), `no sideways scroll at ${w}`).toBe(true);
  }
});

test("font scale 1.3: figures stay on one line and nothing scrolls sideways", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => {
    document.documentElement.style.zoom = "1.3";
  });
  await expect.poll(() => oneLine(page.getByTestId("s05-nav"))).toBe(true);
  for (const v of await page.locator(".s05-metric__value").all()) await expect.poll(() => oneLine(v)).toBe(true);
  expect(await noSideScroll(page)).toBe(true);
});

test("vault selector: a sheet with one row per vault; a vault shows its own value", async ({ page }) => {
  await open(page, "default");
  await page.getByTestId("s05-vault-select").click();
  const sheet = page.getByRole("dialog", { name: "Choose vault" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("option")).toHaveText([/Tracked vaults/, /Vault 0/, /Vault 1/]);
  await sheet.getByRole("option", { name: /Vault 1/ }).click();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$3,004.98");
  await expect(page.getByTestId("s05-vault-select")).toContainText("Reserve");
  await expect(page.getByTestId("s05-positions").locator(".s05-pos")).toHaveCount(1);
  await expect(page.getByTestId("s05-send")).toHaveAttribute("href", `/s/${MULTISIG}/send?vault=1`);
  if (await page.evaluate(() => window.__s05.swapRegistered)) {
    await expect(page.getByTestId("s05-swap")).toHaveAttribute("href", `/s/${MULTISIG}/swap?vault=1`);
  } else await expect(page.getByTestId("s05-swap")).toHaveCount(0);
  await expect(page.getByTestId("s05-assets")).toHaveAttribute("href", `/s/${MULTISIG}/assets?vault=1`);
  await expect(page.getByTestId("s05-day-change")).not.toContainText("today");
});

test("a strip opens its proposal in place, without a reload", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => {
    (window as unknown as { __kept: boolean }).__kept = true;
  });
  await page.getByTestId("s05-needs-row-0").click();
  await expect(page).toHaveURL(new RegExp(`/s/${MULTISIG}/proposals/7`));
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true);
});

test("a health flag at stop joins Needs you", async ({ page }) => {
  await open(page, "health");
  const flag = page.locator("[data-testid^=s05-needs-row-]", { hasText: "One key can approve alone" });
  await expect(flag).toBeVisible();
  await expect(flag).toContainText("Health");
  await expect(flag).toHaveAttribute("href", `/s/${MULTISIG}/health`);
});

test("keyboard selection opens the real receive sheet at the selected vault and restores focus", async ({ page }) => {
  await open(page, "default");
  const selector = page.getByTestId("s05-vault-select");
  await selector.focus();
  await page.keyboard.press("Enter");
  const all = page.getByRole("option", { name: /Tracked vaults/ });
  await all.focus();
  await page.keyboard.press("End");
  await expect(page.getByRole("option", { name: /Vault 1/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$3,004.98");
  await expect(selector).toBeFocused();
  const receive = page.getByTestId("s05-receive");
  await receive.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog", { name: "Receive" })).toBeVisible();
  const address = await page.getByTestId("s06-receive-address").textContent();
  expect(address?.replace(/\s/g, "")).toBe("DYZrDF9yTNMUnRhJvv9nWxqvaYXbYMV2RJUZLgKNdzir");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(receive).toBeFocused();
});

test("a new vault leads to funding and never presents a false performance figure", async ({ page }) => {
  await open(page, "unfunded");
  await expect(page.getByTestId("s05-unfunded")).toBeVisible();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$0.00");
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(page.getByTestId("s05-alloc")).toHaveCount(0);
  await expect(page.getByTestId("s05-metric-net-sol")).toHaveCount(0);
  await expect(page.getByTestId("s05-metric-threshold")).toContainText("2 of 3");
  await page.getByTestId("s05-receive").click();
  await expect(page.getByRole("dialog", { name: "Receive" })).toBeVisible();
});

test("unpriced holdings are never called empty or shown as a zero balance", async ({ page }) => {
  await open(page, "unpriced");
  await expect(page.getByTestId("s05-unpriced")).toContainText("No prices available");
  await expect(page.getByTestId("s05-unfunded")).toHaveCount(0);
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-assets")).toHaveAttribute("href", `/s/${MULTISIG}/assets?vault=0`);
});

test("partial valuation names exclusions and keeps access to assets", async ({ page }) => {
  await open(page, "partial");
  await expect(page.getByTestId("s05-unpriced")).toContainText("1 unpriced asset excluded");
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("s05-day-change")).not.toContainText("today");
  await page.getByTestId("s05-assets").click();
  await expect(page.getByTestId("s06")).toBeVisible();
  expect(new URL(page.url()).searchParams.getAll("vault")).toEqual(["all"]);
  await expect(page.getByTestId("s06-vault-total")).toHaveAttribute("aria-label", "$16,197.40");
});

test("the Risk screen’s saved spend is used on home", async ({ page }) => {
  await open(page, "known-spend");
  await expect(page.getByTestId("s05-metric-runway")).toContainText(/6\.9\smonths/);
  await expect(page.getByTestId("s05-metric-runway")).toContainText("$2,200.00");
  await expect(page.getByTestId("s05-day-change")).not.toContainText("today");
  await expect(page.getByTestId("s05-source")).toBeVisible();
});

for (const state of ["balance-error", "proposals-error", "health-error", "positions-error"]) {
  test(`${state} keeps working sections and only retries the failed read`, async ({ page }) => {
    await page.goto(`${HARNESS}?state=${state}`);
    const banner = page.getByTestId("s05-error");
    await expect(banner).toBeVisible();
    if (state === "balance-error") {
      await expect(page.getByTestId("s05-needs-row-0")).toBeVisible();
      await expect(page.getByTestId("s05-receive")).toBeVisible();
      await expect(page.getByTestId("s05-nav")).toHaveCount(0);
    } else await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
    if (state === "proposals-error") await expect(page.getByTestId("s05-needs")).toHaveCount(0);
    if (state === "health-error") await expect(page.getByTestId("s05-incomplete")).toBeVisible();
    if (state === "positions-error") await expect(page.getByTestId("s05-positions")).toHaveCount(0);
    await expect(page.getByTestId("s05-empty")).toHaveCount(0);
    await page.evaluate(() => window.__s05.recover());
    await banner.getByRole("button", { name: "Try again" }).click();
    await expect(banner).toHaveCount(0);
    await expect(page.getByTestId("s05-nav")).toBeVisible();
    await expect(page.getByTestId("s05-needs")).toBeVisible();
  });
}

test("lagging reads say why they are waiting and recheck automatically", async ({ page }) => {
  await page.goto(`${HARNESS}?state=behind`);
  await expect(page.getByText(/endpoint is catching up/)).toBeVisible();
  await expect(page.getByTestId("s05-error")).toHaveCount(0);
  await expect(page.getByTestId("s05-empty")).toHaveCount(0);
  await page.evaluate(() => window.__s05.recover());
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43", { timeout: 10000 });
});

test("overview shows both payments and warns when they go to the same address", async ({ page }) => {
  await open(page, "payments");
  const row = page.getByTestId("s05-needs-row-0");
  await expect(row).toContainText("2 transfers to 1 account");
  await expect(row).toContainText("3.000000001 SOL");
  await expect(row).toContainText("Repeated destination");
  expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test("home actions open Send, Members and the full active proposal list", async ({ page }) => {
  await open(page, "default");
  await page.getByTestId("s05-send").click();
  await expect(page.getByTestId("s07")).toBeVisible();
  await page.goBack();
  await page.getByTestId("s05-members").click();
  await expect(page.getByTestId("s12")).toBeVisible();
  await page.goBack();
  await page.getByTestId("s05-all-proposals").click();
  await expect(page.getByTestId("s09")).toBeVisible();
  await expect(page).toHaveURL(`/s/${MULTISIG}/proposals?tab=active`);
  await expect(page.getByTestId("s09-filter-vault")).toBeVisible();
});

test("a price gap expands in place and follows the selected vault without changing its valuation", async ({ page }) => {
  await open(page, "gap");
  const warning = page.getByTestId("price-warning");
  const summary = warning.locator("summary");
  await expect(summary).toContainText("SOL prices differ by 3.01%");
  expect((await box(summary)).height).toBeGreaterThanOrEqual(44);
  await expect(warning.getByTestId("price-info-SOL")).toBeHidden();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$16,587.43");
  await expect(page.getByTestId("s05-metric-net-sol")).toContainText("$474.03");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(warning.getByTestId("price-info-SOL")).toBeVisible();
  await expect(warning).toContainText("CoinGecko");
  await expect(warning).toContainText("CoinMarketCap");
  await expect(warning).toContainText("Pyth");
  await expect(warning).toContainText("$142.35");
  await expect(warning.getByRole("link", { name: "View market" })).toHaveAttribute("href", `/s/${MULTISIG}/market`);
  expect(await noSideScroll(page)).toBe(true);
  await page.getByTestId("s05-vault-select").click();
  const sheet = page.getByRole("dialog", { name: "Choose vault" });
  await sheet.getByRole("option", { name: /Vault 1/ }).click();
  await expect(warning).toHaveCount(0);
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$3,004.98");
});

test("a blocked request explains the reasons together at phone and desktop widths", async ({ page }) => {
  const card = page.getByTestId("s05-needs-row-0");
  for (const state of ["watch", "default"]) {
    await open(page, state);
    for (const theme of ["day", "night"]) {
      await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), theme);
      for (const width of isDesktop(page) ? [1280, 1024] : [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(card).toHaveAttribute("data-state", "flagged");
        await expect(card).toContainText("Approval blocked");
        await expect(card).toContainText(state === "watch" ? "Details" : "Review");
        await expect(card).not.toContainText("Review & vote");
        const reasons = card.getByTestId("s05-blocked-reasons");
        await expect(reasons).toHaveText("Vault ownership changes · Unknown program · Simulation mismatch");
        await expect(reasons).toBeVisible();
        expect(await card.locator(".os-strip__tg :is(.os-chk, .os-tag)").count()).toBe(1);
        const clip = await reasons.evaluate(el => {
          const rect = el.getBoundingClientRect();
          const box = el.closest("a")!.getBoundingClientRect();
          return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 ||
            rect.bottom > box.bottom || rect.right > box.right || rect.left < box.left;
        });
        expect(clip).toBe(false);
        expect(await noSideScroll(page)).toBe(true);
      }
    }
    await expect(card).toHaveAttribute("href", /proposals\/7/);
  }
});
