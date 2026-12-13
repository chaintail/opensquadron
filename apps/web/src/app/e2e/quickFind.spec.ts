import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { connectWallet, go, open, smallTargets } from "../../features/connect/e2e/harness/open.ts";
import { walletScript } from "../../features/connect/e2e/harness/wallet.ts";
import { decodeBase58, shortAddress } from "../address.ts";
import { BOOK_KEY, LEGACY_BOOK_KEY, bookKey } from "../../features/squadrons/storedBook.ts";
import { STORAGE_KEY } from "../settings.ts";

const id = snapshot.multisig;
const second = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const root = "/s/" + id;
const names = { [BOOK_KEY]: JSON.stringify({ names: { [id]: "Operations", [second]: "Reserves" } }) };
const pair = {
  "opensquadron.settings.v1": JSON.stringify({
    version: 1, network: "mainnet-beta", explorer: "solscan", pinned: [], serverUrl: "",
    rpcPrimary: "https://first.example", rpcSecondary: "https://other.invalid",
  }),
};
const dialog = (page: Page) => page.getByRole("dialog", { name: "Quick find" });
const box = (page: Page) => dialog(page).getByRole("combobox");
const selected = (page: Page) => dialog(page).getByRole("option", { selected: true });
const mobile = (page: Page) => page.viewportSize()!.width < 1100;

test("the shell and Quick find only use the active network's current name @compact", async ({ page }) => {
  const dev = bookKey("devnet");
  const label = (value: string) => JSON.stringify({ version: 1, added: [id], names: { [id]: value } });
  const replace = (key: string, value: string) => page.evaluate(({ key, value }) => {
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "untrusted" }));
  }, { key, value });
  await open(page, root, { storage: { ...names, [LEGACY_BOOK_KEY]: label("Old unscoped alias"), [dev]: label("Practice") } });
  const current = page.getByTestId(mobile(page) ? "shell-squadron-phone" : "shell-squadron");
  await expect(current).toHaveAccessibleName(/^Operations/);
  await replace(STORAGE_KEY, JSON.stringify({ network: "devnet" }));
  await expect(current).toHaveAccessibleName(/^Practice/);
  await replace(dev, label("Dev reserve"));
  await expect(current).toHaveAccessibleName(/^Dev reserve/);
  await replace(BOOK_KEY, label("Personal"));
  await expect(current).toHaveAccessibleName(/^Dev reserve/);
  await invoke(page);
  await expect(dialog(page)).toContainText("Dev reserve");
  await expect(dialog(page)).not.toContainText("Old unscoped alias");
  await expect(dialog(page)).not.toContainText("Personal");
  await page.keyboard.press("Escape");
  await go(page, root);
  await replace(STORAGE_KEY, JSON.stringify({ network: "mainnet-beta" }));
  await expect(current).toHaveAccessibleName(/^Personal/);
  await replace(BOOK_KEY, "bad");
  await expect(current).toHaveAccessibleName(new RegExp("^" + shortAddress(id)));
});

async function invoke(page: Page) {
  if (mobile(page) && new URL(page.url()).pathname !== "/more") await page.getByTestId("tab-more").click();
  const trigger = page.getByRole("button", { name: "Quick find", exact: true });
  await trigger.click();
  await expect(box(page)).toBeFocused();
  return trigger;
}

/** Check whether the shell claims a shortcut without triggering the browser's own command. */
function claimed(page: Page, selector?: string) {
  return page.evaluate(sel => {
    const element = sel ? document.querySelector(sel) : document.activeElement;
    if (!element) throw new Error("No keyboard target");
    return !element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "k", ctrlKey: true }));
  }, selector);
}

test("the trigger fits both themes, preserves the frame and returns focus @compact", async ({ page }) => {
  await open(page, root + "/members", { storage: names });
  const header = page.getByTestId("app-header");
  const nav = page.getByRole("navigation", { name: "Main" });
  const count = await nav.locator("a:visible").count();
  if (mobile(page)) expect(count).toBe(5);
  const bounds = await nav.boundingBox();
  const head = await header.boundingBox();
  const colors = [];
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const trigger = await invoke(page);
    const rect = await trigger.boundingBox();
    expect(rect!.height).toBeGreaterThanOrEqual(44);
    expect(rect!.width).toBeGreaterThanOrEqual(44);
    await expect(dialog(page)).toContainText("Operations");
    await expect(dialog(page)).toContainText(shortAddress(id));
    await expect(selected(page)).toContainText("Proposals");
    expect(await smallTargets(page, 'dialog[data-testid="quick-find"]')).toEqual([]);
    const metrics = await dialog(page).evaluate(el => {
      const panel = el.querySelector(".os-sheet__panel")!;
      const viewport = window.visualViewport!;
      return {
        color: getComputedStyle(panel).backgroundColor,
        horizontal: [document.documentElement, panel, el.querySelector("[role=listbox]")!].some(node => node.scrollWidth > node.clientWidth + 1),
        panelFits: panel.getBoundingClientRect().bottom <= viewport.height + 1 && panel.getBoundingClientRect().top >= -1,
      };
    });
    colors.push(metrics.color);
    expect(metrics.horizontal).toBe(false);
    expect(metrics.panelFits).toBe(true);
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(box(page)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(selected(page)).toContainText("Assets");
    expect(await box(page).getAttribute("aria-activedescendant")).toBe(await selected(page).getAttribute("id"));
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(selected(page)).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await header.boundingBox()).toEqual(head);
    expect(await nav.boundingBox()).toEqual(bounds);
    expect(await nav.locator("a:visible").count()).toBe(count);
  }
  expect(colors[0]).not.toEqual(colors[1]);
});

test("private searches stay local, help and read-only pages are useful without a wallet @compact", async ({ page }) => {
  await open(page, "/");
  expect(await claimed(page, "main")).toBe(false);
  await expect(page.getByRole("button", { name: "Quick find" })).toHaveCount(0);
  await go(page, "/squadrons");
  await invoke(page);
  const before = page.url();
  const state = await page.evaluate(() => [history.length, history.state, { ...localStorage }, { ...sessionStorage }]);
  const requests: string[] = [];
  page.on("request", req => requests.push(req.url()));
  await dialog(page).getByRole("button", { name: "Help", exact: true }).click();
  await expect(box(page)).toBeFocused();
  await expect(dialog(page)).toContainText("without connecting a wallet");
  await expect(selected(page)).toContainText("Squadrons");
  await box(page).fill("confidential recipient 4488110");
  await expect(dialog(page)).toContainText("No matching pages");
  await page.keyboard.press("Enter");
  await box(page).fill("#6");
  await expect(dialog(page).getByRole("option")).toHaveCount(0);
  await dialog(page).getByRole("button", { name: "Clear search" }).click();
  await expect(box(page)).toBeFocused();
  expect(page.url()).toBe(before);
  expect(await page.evaluate(() => [history.length, history.state, { ...localStorage }, { ...sessionStorage }])).toEqual(state);
  expect(requests.filter(url => !url.includes("/node_modules/"))).toEqual([]);
  await box(page).fill("AI");
  await selected(page).click();
  await expect(page).toHaveURL(/\/ai-apps$/);
  await expect(page.getByTestId("s27-signin")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

test("Help and setup opens the guide by keyboard and touch, then leaves search ready @compact", async ({ page }) => {
  await open(page, "/squadrons");
  await invoke(page);
  const guide = dialog(page).getByRole("link", { name: "Help and setup", exact: true });
  const help = dialog(page).getByRole("button", { name: "Help", exact: true });
  await expect(guide).toHaveCount(0);
  await help.click();
  await expect(guide).toHaveAttribute("href", "/settings?help=setup");
  await help.click();
  await expect(guide).toHaveCount(0);
  await expect(box(page)).toHaveValue("");
  await box(page).fill("guide");
  await expect(selected(page)).toContainText("Squadrons");
  await expect(guide).toBeInViewport({ ratio: 1 });
  expect(await smallTargets(page, 'dialog[data-testid="quick-find"]')).toEqual([]);
  await page.keyboard.press("Tab");
  await expect(dialog(page).getByRole("button", { name: "Clear search" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(guide).toBeFocused();
  if (mobile(page)) await guide.tap();
  else await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings\?help=setup$/);
  await expect(dialog(page)).toHaveCount(0);
  const sheet = page.getByRole("dialog", { name: "Help and setup", exact: true });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute("data-testid", "s02-help-sheet");
  expect(await claimed(page, "main")).toBe(false);
  await page.keyboard.press("Escape");
  await expect(sheet).not.toBeVisible();
  await expect(page).toHaveURL(/\/settings$/);
  await page.keyboard.press("Control+k");
  await expect(box(page)).toHaveValue("");
  await expect(guide).toHaveCount(0);
});

test("proposal numbers stay scoped and native Back follows the original route", async ({ page }) => {
  await open(page, root + "/assets", { storage: names });
  await page.keyboard.press("Meta+k");
  await expect(box(page)).toBeFocused();
  await box(page).fill("help");
  await expect(dialog(page)).toContainText("Use Search in Proposals");
  await expect(dialog(page).getByRole("link", { name: "Help and setup" })).toHaveAttribute("href", "/settings?help=setup");
  await box(page).fill("#6");
  await expect(dialog(page).getByRole("link")).toHaveCount(0);
  await expect(selected(page)).toContainText("Proposal #6");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(root + "/proposals/6$"));
  await expect(page.getByTestId("s10")).toBeVisible();
  expect(await claimed(page, "main")).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(root + "/assets$"));
  await page.keyboard.press("Control+k");
  await expect(box(page)).toHaveValue("");
  await box(page).fill("receive");
  await go(page, "/s/" + second + "/members");
  await expect(dialog(page)).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(box(page)).toHaveValue("");
  await expect(dialog(page)).toContainText("Reserves");
  await expect(dialog(page)).not.toContainText("Operations");
  await page.goBack();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(root + "/assets$"));
});

test("watch mode uses the real inbox selectors and protects editors, sheets and signing routes", async ({ page }) => {
  await open(page, root + "/members", { storage: { ...names, "opensquadron.watch.v1": snapshot.members[0]!.key } });
  await invoke(page);
  for (const term of ["transfer", "swap"]) {
    await box(page).fill(term);
    await expect(selected(page)).toContainText("history");
  }
  await box(page).fill("pending votes");
  await expect(selected(page)).toContainText("Waiting proposals");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s09-filter-stage")).toHaveValue("waiting");
  await page.keyboard.press("Control+k");
  await box(page).fill("Vault 1");
  await expect(selected(page)).toContainText("Vault 1 proposals");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s09-filter-vault")).toHaveValue("1");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search proposals" });
  await search.fill("open memo");
  expect(await claimed(page)).toBe(false);
  await expect(search).toHaveValue("open memo");
  await page.getByTestId("identity-button").click();
  await expect(page.getByRole("dialog", { name: "Watching" })).toBeVisible();
  expect(await claimed(page, "main")).toBe(false);
  await expect(dialog(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await go(page, root + "/apps");
  expect(await claimed(page, "main")).toBe(false);
  await go(page, root + "/proposals/6/sign/approve");
  await expect(page).toHaveURL(/\/sign\/approve$/);
  expect(await claimed(page, "main")).toBe(false);
  await expect(dialog(page)).toHaveCount(0);
});

test("member shortcuts track real account changes without a wallet request", async ({ page }) => {
  await open(page, "/squadrons", { storage: { ...names, ...pair } });
  // Register only the public key of the fixture member. The adapter refuses signatures.
  await page.evaluate(walletScript(["Phantom"], Array.from(decodeBase58(snapshot.members[0]!.key)!)));
  await connectWallet(page);
  await go(page, root + "/members");
  await expect(page.locator(".os-netline [data-state=ok]")).toHaveCount(1);
  await invoke(page);
  await box(page).fill("transfer");
  await expect(selected(page)).toContainText("Send");
  await box(page).fill("swap");
  await expect(selected(page)).toContainText("Review a quote");
  await box(page).fill("pending votes");
  await expect(selected(page)).toContainText("My pending votes");
  await page.evaluate(() => window.__changeKey.Phantom!());
  await expect(dialog(page)).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(box(page)).toHaveValue("");
  await box(page).fill("pending votes");
  await expect(selected(page)).toContainText("Waiting proposals");
  await box(page).fill("transfer");
  await expect(selected(page)).toContainText("history");
  await box(page).fill("receive");
  await selected(page).click();
  await expect(page).toHaveURL(new RegExp(root + "/assets$"));
  await expect(page.getByTestId("s06-receive")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});
test("a long squadron name leaves room for settings and the identity at the desktop breakpoint", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  const long = "Treasury income and expenses for headquarters " + "A".repeat(48);
  await open(page, root + "/members", { storage: {
    [BOOK_KEY]: JSON.stringify({ names: { [id]: long } }),
    "opensquadron.watch.v1": snapshot.members[0]!.key,
  } });
  await expect(page.getByTestId("shell-find")).toBeVisible();
  const fits = await page.getByTestId("app-header").evaluate(el => {
    const bounds = (sel: string) => el.querySelector(sel)!.getBoundingClientRect();
    const header = el.getBoundingClientRect();
    const left = bounds(".os-crumb");
    const right = bounds(".os-top__end");
    return left.right <= right.left && right.right <= header.right && left.left >= header.left &&
      [...el.querySelectorAll("button")].every(b => b.getBoundingClientRect().bottom <= header.bottom);
  });
  expect(fits).toBe(true);
  await invoke(page);
  const slug = dialog(page).getByText(shortAddress(id), { exact: true });
  await expect(slug).toBeInViewport();
  await box(page).fill("sites");
  await expect(selected(page)).toContainText("Apps");
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByTestId("shell-find")).toBeFocused();
});
