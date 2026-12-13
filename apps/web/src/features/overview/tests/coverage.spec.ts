import { expect, test } from "@playwright/test";
import { vaultPda } from "@opensquadron/squads";
import type { Page } from "@playwright/test";

const MULTISIG = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const ROOT = `/s/${MULTISIG}`;

test.beforeEach(async ({ page }) => {
  await page.route(/^https?:\/\/(?!localhost:)/, (route) => route.abort());
});

async function open(page: Page, state: string) {
  await page.goto(`/src/features/overview/tests/harness.html?state=${state}`);
  await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

test("the verified vault picker works before venue equity and keeps keyboard focus as values arrive", async ({ page }) => {
  await open(page, "hold-venue");
  await expect(page.getByTestId("s05-checking")).toBeVisible();
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(page.getByTestId("s05-assets")).toHaveAttribute("href", `${ROOT}/assets?vault=all`);
  await expect(page.getByTestId("s05-needs-row-0")).toHaveAttribute("href", /proposals\/7/);
  const trigger = page.getByTestId("s05-vault-select");
  await trigger.press("Enter");
  const list = page.getByRole("listbox", { name: "Choose vault" });
  await expect(list).not.toContainText("$");
  await list.getByRole("option").first().press("End");
  const reserve = list.getByRole("option", { name: /Vault 1/ });
  await expect(reserve).toBeFocused();
  await page.evaluate(() => window.__s05.release());
  await expect(reserve).toContainText("$3,004.98");
  await expect(reserve).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  await expect(page.getByTestId("s05-send")).toHaveAttribute("href", `${ROOT}/send?vault=1`);
  expect(await page.evaluate(() => window.__s05.reads.useBalances ?? 0)).toBe(0);
});

test("a pending price never prevents receiving or opening a proposal", async ({ page }) => {
  await open(page, "hold-price");
  await expect(page.getByTestId("s05-checking")).toBeVisible();
  await expect(page.getByTestId("s05-positions")).toBeVisible();
  const receive = page.getByTestId("s05-receive");
  await receive.press("Enter");
  await expect(page.getByTestId("s06-receive-address")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(receive).toBeFocused();
  await page.getByTestId("s05-needs-row-0").click();
  await expect(page).toHaveURL(new RegExp(`${ROOT}/proposals/7`));
});

test("the tracked total, source, receive address and metrics identify sparse coverage", async ({ page }) => {
  await open(page, "sparse");
  const selector = page.getByTestId("s05-vault-select");
  await expect(selector).toHaveText("Vaults 0, 7, 255");
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$172.75");
  await expect(page.getByTestId("s05-send")).toHaveAttribute("href", `${ROOT}/send?vault=7`);
  await expect(page.getByTestId("s05-swap")).toHaveAttribute("href", `${ROOT}/swap?vault=7`);
  await expect(page.getByTestId("s05-find")).toHaveAttribute("href", `${ROOT}/assets?findVault=1`);
  await selector.click();
  await expect(page.getByRole("option")).toHaveText([/Tracked vaults.*172.75/, /Vault 0.*0.00/, /Vault 7.*172.75/, /Vault 255.*0.00/]);
  await page.getByRole("option", { name: /Vault 7/ }).click();
  await expect(page.getByTestId("s05-assets")).toHaveAttribute("href", `${ROOT}/assets?vault=7`);
  await expect(page.getByText("Across vaults 0, 7, 255")).toBeVisible();
  await page.getByTestId("s05-receive").click();
  const receive = page.getByTestId("s06-receive-address");
  expect((await receive.innerText()).replace(/\s/g, "")).toBe(vaultPda(MULTISIG, 7));
  await page.keyboard.press("Escape");
  await selector.click();
  await page.getByRole("option", { name: /Vault 255/ }).click();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$0.00");
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await page.getByTestId("s05-find").click();
  await expect(page).toHaveURL(new RegExp(`${ROOT}/assets\\?findVault=1$`));
  const input = page.getByTestId("find-vault-index");
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("find-vault-save")).toBeDisabled();
  await input.fill("7");
  await expect(page.getByTestId("find-vault-address")).toHaveText(vaultPda(MULTISIG, 7));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("opensquadron.vaults.")))).toEqual([]);
});

test("a wallet switch clears the old address sheet, local selection and member-only actions", async ({ page }) => {
  await open(page, "sparse");
  const selector = page.getByTestId("s05-vault-select");
  await selector.click();
  await page.getByRole("option", { name: /Vault 7/ }).click();
  await page.getByTestId("s05-receive").click();
  await expect(page.getByTestId("s06-receive-address")).toBeVisible();
  const before = await page.evaluate(() => window.__s05.reads.useOverview);
  await page.evaluate(key => window.__s05.changeAccount?.(key), MULTISIG);
  await expect(page.getByRole("dialog", { name: "Receive" })).toHaveCount(0);
  await expect(page.getByTestId("s06-receive-address")).toBeHidden();
  await expect(page.getByTestId("s06-receive-address")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(selector).toHaveText("Choose vault");
  await expect(page.getByTestId("s05-selection-error")).toBeVisible();
  await expect(page.getByTestId("s05-needs")).not.toContainText("Review to execute");
  expect(await page.evaluate(() => window.__s05.reads.useOverview)).toBe(before);
});

test("an account event invalidates actions before the adapter publishes a replacement", async ({ page }) => {
  await open(page, "sparse");
  await expect(page.getByTestId("s05-send")).toBeVisible();
  await page.getByTestId("s05-receive").click();
  await expect(page.getByRole("dialog", { name: "Receive" })).toBeVisible();
  await page.evaluate(key => window.__s05.changeAccount!(key, true), MULTISIG);
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Receive" })).toHaveCount(0);
  await expect(page.getByTestId("s05-needs")).not.toContainText("Review to execute");
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$172.75");
});

test("a failed projection can show independently read holdings without a treasury value", async ({ page }) => {
  await open(page, "sparse-error");
  await expect(page.getByTestId("s05-holdings")).toContainText(/1\.2500\sSOL\. Excludes venues/);
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveAttribute("href", `${ROOT}/send?vault=7`);
  const before = await page.evaluate(() => window.__s05.reads);
  await page.evaluate(() => window.__s05.recover());
  await page.getByTestId("s05-error").getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$172.75");
  await expect(page.getByTestId("s05-holdings")).toHaveCount(0);
  const after = await page.evaluate(() => window.__s05.reads);
  expect(after.useBalances).toBe(before.useBalances);
  expect(after.usePositions).toBe(before.usePositions);
  expect(after.useProposals).toBe(before.useProposals);
});

test("a second failed read never becomes a zero and holdings can retry independently", async ({ page }) => {
  await open(page, "sparse-no-read");
  const unavailable = page.getByTestId("s05-unavailable");
  await expect(unavailable).toContainText("Vault holdings unavailable");
  await expect(page.getByTestId("s05-receive")).toBeVisible();
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await page.evaluate(() => window.__s05.recover());
  await unavailable.getByRole("button", { name: "Refresh holdings" }).click();
  await expect(page.getByTestId("s05-holdings")).toContainText(/1\.2500\sSOL/);
  await expect(page.getByTestId("s05-error")).toContainText("treasury value");
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
});

test("an owner mismatch withholds the total and transfer source but keeps the queue", async ({ page }) => {
  await open(page, "sparse-mismatch");
  await expect(page.getByTestId("s05-scope-error")).toBeVisible();
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await expect(page.getByTestId("s05-needs-row-0")).toBeVisible();
});

test("a duplicate vault request cannot silently switch to zero", async ({ page }) => {
  await open(page, "sparse&vault=7&vault=0");
  await expect(page.getByTestId("s05-selection-error")).toBeVisible();
  await expect(page.getByTestId("s05-nav")).toHaveCount(0);
  await expect(page.getByTestId("s05-receive")).toHaveCount(0);
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await page.getByTestId("s05-vault-select").click();
  await page.getByRole("option", { name: /Vault 7/ }).click();
  await expect(page.getByTestId("s05-nav")).toHaveAttribute("aria-label", "$172.75");
  expect(new URL(page.url()).searchParams.getAll("vault")).toEqual(["7"]);
});

test("coverage and actions fit in both themes with readable text and full hit targets", async ({ page }) => {
  await open(page, "sparse-error");
  await expect(page.getByTestId("s05-holdings")).toBeVisible();
  for (const theme of ["day", "night", "day"]) {
    await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), theme);
    const results = await page.evaluate(() => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = ctx.canvas.height = 1;
      const luminance = () => {
        const channels = ctx.getImageData(0, 0, 1, 1).data;
        const linear = (i: number) => {
          const n = channels[i]! / 255;
          return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
        };
        return linear(0) * 0.2126 + linear(1) * 0.7152 + linear(2) * 0.0722;
      };
      const inspected = ["vault-select", "assets", "find", "holdings", "receive"].map(name => {
        const el = document.querySelector<HTMLElement>(`[data-testid="s05-${name}"]`)!;
        const parents: Element[] = [];
        for (let node: Element | null = el; node; node = node.parentElement) parents.unshift(node);
        ctx.clearRect(0, 0, 1, 1);
        for (const p of parents) {
          ctx.fillStyle = getComputedStyle(p).backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
        }
        const bg = luminance();
        ctx.fillStyle = getComputedStyle(el).color;
        ctx.fillRect(0, 0, 1, 1);
        const fg = luminance();
        const rect = el.getBoundingClientRect();
        return {
          name, ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
          fits: rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1,
          touch: name === "holdings" || (rect.width >= 44 && rect.height >= 44),
        };
      });
      return { inspected, spills: document.documentElement.scrollWidth > innerWidth };
    });
    expect(results.spills).toBe(false);
    expect(results.inspected.filter(r => !r.fits || r.ratio < 4.5 || !r.touch)).toEqual([]);
  }
});

test("Back restores an explicit source or all vaults without an extra history step", async ({ page }) => {
  await open(page, "default");
  const id = (key: string) => page.getByTestId("s05-" + key);
  const selector = id("vault-select");
  const length = await page.evaluate(() => history.length);
  await selector.press("Enter");
  await page.getByRole("option", { name: /Vault 1/ }).press("Enter");
  await expect(selector).toBeFocused();
  const entry = new URL(page.url());
  expect(entry.searchParams.getAll("vault")).toEqual(["1"]);
  expect(entry.searchParams.get("state")).toBe("default");
  expect(await page.evaluate(() => history.length)).toBe(length);
  await id("assets").click();
  await expect(page.getByTestId("s06-vault-select-1")).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => history.state.osPrev)).toBe(entry.pathname + entry.search);
  await page.goBack();
  await expect(selector).toContainText("Reserve");
  await expect(id("send")).toHaveAttribute("href", `${ROOT}/send?vault=1`);
  await expect(id("assets")).toHaveAttribute("href", `${ROOT}/assets?vault=1`);
  await selector.click();
  await page.getByRole("option", { name: /Tracked vaults/ }).click();
  expect(new URL(page.url()).searchParams.getAll("vault")).toEqual(["all"]);
  await id("assets").click();
  await expect(page.getByTestId("s06-vault-select-all")).toHaveAttribute("aria-checked", "true");
  await page.goBack();
  await expect(selector).toHaveText("Vaults 0, 1");
  await expect(id("assets")).toHaveAttribute("href", `${ROOT}/assets?vault=all`);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});

test("Back into a vault forgotten from a second tab blocks the funded default until chosen", async ({ page, context }) => {
  await page.addInitScript(multisig => {
    localStorage.setItem("opensquadron.vaults.v1.mainnet-beta." + multisig,
      JSON.stringify({ version: 1, network: "mainnet-beta", multisig, indexes: [7] }));
  }, MULTISIG);
  await open(page, "sparse-tracked");
  const id = (key: string) => page.getByTestId("s05-" + key);
  await id("vault-select").click();
  await page.getByRole("option", { name: /Vault 7/ }).click();
  await expect(id("send")).toHaveAttribute("href", `${ROOT}/send?vault=7`);
  await id("assets").click();
  await expect(page.getByTestId("s06-vault-select-7")).toHaveAttribute("aria-checked", "true");
  const other = await context.newPage();
  await other.route(/^https?:\/\/(?!localhost:)/, route => route.abort());
  await open(other, "sparse-tracked");
  await other.getByTestId("s05-find").click();
  await other.getByTestId("find-vault-index").fill("7");
  await other.getByTestId("find-vault-forget").click();
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
  await other.close();
  await page.goBack();
  await expect(id("selection-error")).toBeVisible();
  await expect(id("vault-select")).toHaveText("Choose vault");
  for (const name of ["receive", "send", "swap", "nav"]) await expect(id(name)).toHaveCount(0);
  await id("vault-select").press("Enter");
  await expect(page.getByRole("option", { selected: true })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /Vault 7/ })).toHaveCount(0);
  await page.getByRole("option", { name: /Vault 0/ }).press("Enter");
  await expect(id("send")).toHaveAttribute("href", `${ROOT}/send?vault=0`);
  expect(await page.evaluate(() => window.__s05.walletRequests)).toBe(0);
});
