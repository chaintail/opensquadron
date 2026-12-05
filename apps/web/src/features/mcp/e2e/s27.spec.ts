/**
 * S27 AI apps at 1280 and 390 px on the fixture client: the address and its copy, the two ways to
 * sign in, the paired apps and their removal, the tool list, and every state the screen file lists.
 * Run from apps/web (captures with SHOTS_DIR set):
 *
 *   npx playwright test -c src/features/connect/e2e/playwright.config.ts src/features/mcp/e2e
 */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { connectWallet, go, lines, open, shot, smallTargets } from "../../connect/e2e/harness/open.ts";
import type { FixtureCase } from "../fixtureClient.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const SERVER = "https://squad.example";
const ADDRESS = `${SERVER}/mcp`;
const SETTINGS = "opensquadron.settings.v1";
const WATCH = "opensquadron.watch.v1";
const settings = (serverUrl: string) => JSON.stringify({ version: 1, network: "mainnet-beta", serverUrl, rpcPrimary: null, rpcSecondary: null, explorer: "solscan", pinned: [] });
const KEY = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const app = (id: string, name: string, scopes: ("read" | "write")[], lastCallAt: number | null) => ({ clientId: id, name, mode: "oauth" as const, key: KEY, scopes, pairedAt: Date.UTC(2026, 11, 3, 14, 2), lastCallAt });
const TOOLS_READ = ["list_squadrons", "get_treasury", "get_positions", "get_exposure", "list_proposals", "analyze_proposal", "get_policies", "check_compliance", "simulate_hedge"];
const TOOLS_DRAFT = ["draft_transfer", "draft_swap", "draft_perp_order"];

/** Opens the screen as a member with a wallet, with the fixture client bent into a case. */
async function member(page: Page, fixture: FixtureCase = {}, options: { server?: string; wallet?: boolean } = {}) {
  await page.addInitScript((c) => {
    (window as unknown as { __mcpCase: unknown }).__mcpCase = c;
  }, fixture);
  const server = options.server ?? SERVER;
  await open(page, "/ai-apps", { wallets: ["Phantom"], storage: { [SETTINGS]: settings(server) } });
  if (options.wallet !== false) {
    await connectWallet(page);
    await go(page, "/ai-apps");
  }
  await page.getByTestId("s27").waitFor();
}

async function hold(page: Page, testId: string, ms: number) {
  const box = (await page.getByTestId(testId).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  await page.mouse.up();
}

const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe("S27 AI apps", () => {
  test("default: address first, then sign in, paired apps, tools", async ({ page }, info) => {
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read", "write"], Date.now() - 2 * 60_000)] });
    await expect(page.getByRole("heading", { name: "AI apps", level: 1 })).toBeVisible();
    await expect(page.getByTestId("s27-address")).toHaveText(ADDRESS);
    await expect(page.getByTestId("s27-copy")).toHaveText("Copy");
    // Order on the page: address, sign in, paired apps; tools beside them (desktop) or after them (phone).
    const top = async (id: string) => (await page.getByTestId(id).boundingBox())!.y;
    expect(await top("s27-address-card")).toBeLessThan(await top("s27-signin"));
    expect(await top("s27-signin")).toBeLessThan(await top("s27-paired"));
    if (phone(info)) expect(await top("s27-paired")).toBeLessThan(await top("s27-tools"));
    const heads = await page.locator("main h2").allInnerTexts();
    expect(heads.map((h) => h.toLowerCase())).toEqual(["paired apps", "tools"]);
    // The address card starts high: within 0.18 (phone) or 0.20 (desktop) of the window height, counted from the page's own top.
    const view = page.viewportSize()!.height;
    const origin = (await page.locator("main").boundingBox())!.y;
    expect(((await page.getByTestId("s27-address-card").boundingBox())!.y - origin) / view).toBeLessThanOrEqual(phone(info) ? 0.18 : 0.2);
    // One filled button on the screen.
    await expect(page.locator("main .os-btn--primary")).toHaveCount(1);
    // The address card carries one line of address on desktop and at most 2 on a phone.
    const addressLines = await lines(page, '[data-testid="s27-address"]');
    expect(addressLines).toBeLessThanOrEqual(phone(info) ? 2 : 1);
    // The copy button uses layout.controlHeightSmall (48 px in Onyx).
    const copy = (await page.getByTestId("s27-copy").boundingBox())!;
    expect(Math.round(copy.height)).toBe(tokens.layout.controlHeightSmall);
    // Columns: 58 / 42 on desktop with a layout.columnGap (24 px) gap; one column inside layout.gutterPhone (20 px) at 390.
    const main = (await page.locator(".s27-main").boundingBox())!;
    const side = (await page.locator(".s27-side").boundingBox())!;
    if (phone(info)) {
      const expectedWidth = tokens.layout.phoneWidth - 2 * tokens.layout.gutterPhone;
      expect(Math.round(main.width)).toBe(expectedWidth);
      expect(Math.round(side.width)).toBe(expectedWidth);
    } else {
      const total = main.width + side.width + (side.x - (main.x + main.width));
      expect(Math.abs(main.width / total - 0.58)).toBeLessThanOrEqual(0.02);
      expect(Math.round(side.x - (main.x + main.width))).toBe(tokens.layout.columnGap);
    }
    // Mode segments: 2.
    await expect(page.getByTestId("s27-mode").getByRole("radio")).toHaveCount(2);
    await expect(page.getByTestId("s27-mode-wallet")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("s27-steps").locator("li")).toHaveText(["1 Add the address in ChatGPT", "2 Sign in with your wallet", "3 Pick Read or Read and write"]);
    for (const n of [1, 2, 3]) expect(await lines(page, `[data-testid="s27-steps"] li:nth-child(${n})`)).toBe(1);
    // The paired app: name, tags, times, a hold button.
    const row = page.getByTestId("s27-client-client-chatgpt");
    await expect(row).toContainText("ChatGPT");
    await expect(row.locator(".os-tag")).toHaveText(["Read", "Write"]);
    await expect(row).toContainText("Paired 3 Dec 14:02");
    await expect(row).toContainText(/Last call 2\smin/);
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(phone(info) ? 64 : 56);
    await expect(page.getByTestId("s27-client-remove-client-chatgpt")).toHaveText("Remove");
    expect(await noSideways(page)).toBe(true);
    await shot(page, `S27-${frame(info)}-day-default`);
  });

  test("tools: 13 rows in three groups, tool names as the contract has them, submit marked", async ({ page }, info) => {
    await member(page);
    for (const name of [...TOOLS_READ, ...TOOLS_DRAFT, "submit_proposal"]) await expect(page.getByTestId(`s27-tool-${name}`)).toHaveCount(1);
    await expect(page.locator('[data-testid^="s27-tool-"]:not([data-testid$="-blocked"])')).toHaveCount(13);
    await expect(page.getByTestId("s27-tools-read").locator("li")).toHaveCount(9);
    await expect(page.getByTestId("s27-tools-draft").locator("li")).toHaveCount(3);
    await expect(page.getByTestId("s27-tools-submit").locator("li")).toHaveCount(1);
    const groups = await page.getByTestId("s27-tools").locator("section").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
    expect(groups).toEqual(["s27-tools-read", "s27-tools-draft", "s27-tools-submit"]);
    await expect(page.getByTestId("s27-tool-analyze_proposal")).toContainText("Check a proposal");
    await expect(page.getByTestId("s27-tool-get_policies")).toContainText("Policy");
    await expect(page.getByTestId("s27-tools-draft")).toContainText("Creates nothing");
    const submit = page.getByTestId("s27-tool-submit_proposal");
    await expect(submit).toContainText("Submit proposal");
    await expect(submit).toContainText("Press and hold in the card");
    await expect(submit).toContainText("Needs an active agent");
    await expect(page.getByTestId("s27-tool-submit_proposal-blocked")).toHaveText("Model cannot call");
    expect(await page.locator('[data-testid="s27-tool-submit_proposal"] .os-glyph').count()).toBe(1);
    // Names are set in the mono face.
    expect(await page.getByTestId("s27-tool-get_treasury").locator(".s27-tool__name").evaluate((el) => getComputedStyle(el).fontFamily.toLowerCase())).toContain("mono");
    if (phone(info)) {
      // Groups after the first start folded; "Read 9" opens or folds its group.
      await expect(page.getByTestId("s27-tool-get_treasury")).toBeVisible();
      await expect(page.getByTestId("s27-tool-draft_swap")).toBeHidden();
      await expect(page.getByTestId("s27-tool-submit_proposal")).toBeHidden();
      const toggle = page.getByTestId("s27-tools-draft-toggle");
      await expect(toggle).toHaveAccessibleName("Draft 3");
      await toggle.click();
      await expect(page.getByTestId("s27-tool-draft_swap")).toBeVisible();
      await page.getByTestId("s27-tools-submit-toggle").click();
      await expect(page.getByTestId("s27-tool-submit_proposal")).toBeVisible();
      await shot(page, "S27-390-day-tools-open");
      await page.getByTestId("s27-tools-read-toggle").click();
      await expect(page.getByTestId("s27-tool-get_treasury")).toBeHidden();
      await expect(page.getByTestId("s27-tools-read-toggle")).toHaveAccessibleName("Read 9");
    } else {
      await expect(page.getByTestId("s27-tool-submit_proposal")).toBeVisible();
      await expect(page.getByTestId("s27-tools-read-toggle")).toHaveCount(0);
      const row = (await page.getByTestId("s27-tool-get_treasury").boundingBox())!;
      expect(row.height).toBeGreaterThanOrEqual(44);
    }
  });

  test("copy: the address goes on the clipboard, the button reads Copied for 2 s and swaps in place", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await member(page);
    const button = page.getByTestId("s27-copy");
    const before = (await button.boundingBox())!;
    await button.click();
    await expect(button).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ADDRESS);
    const during = (await button.boundingBox())!;
    expect([Math.round(during.x), Math.round(during.y), Math.round(during.width)]).toEqual([Math.round(before.x), Math.round(before.y), Math.round(before.width)]);
    await expect(button).toHaveText("Copy", { timeout: 4000 });
  });

  test("hit areas are at least 44 px on a phone", async ({ page }, info) => {
    test.skip(!phone(info));
    await member(page);
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
  });

  test("remove: a tap only teaches, a hold fills, letting go early keeps the row", async ({ page }, info) => {
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read", "write"], Date.now() - 120_000), app("client-claude", "Claude", ["read"], null)] });
    const remove = page.getByTestId("s27-client-remove-client-chatgpt");
    await expect(remove).toHaveAccessibleName("Hold to remove ChatGPT");
    // A tap does nothing but say how.
    await remove.click();
    await expect(remove).toHaveText("Hold to remove");
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
    // Holding reads "Keep holding" and fills. The duration is stretched for this look so a slow capture cannot finish the hold.
    await page.evaluate(() => document.documentElement.style.setProperty("--motion-hold-to-confirm", "5000ms"));
    const box = (await remove.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1500);
    await expect(remove).toHaveText("Keep holding");
    await expect(remove).toHaveAttribute("data-phase", "holding");
    const fill = await remove.locator(".s27-hold__fill").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
    expect(fill).toBeGreaterThan(0.15);
    expect(fill).toBeLessThan(0.9);
    if (phone(info)) await shot(page, "S27-390-day-removing");
    // Letting go early keeps the row.
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
  });

  test("remove: a hold of 1.1 s ends the grant and the row collapses", async ({ page }, info) => {
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read", "write"], Date.now() - 120_000), app("client-claude", "Claude", ["read"], null)] });
    await hold(page, "s27-client-remove-client-chatgpt", 1500);
    await expect(page.getByTestId("s27-client-client-chatgpt")).toHaveCount(0, { timeout: 3000 });
    await expect(page.getByTestId("s27-client-client-claude")).toBeVisible();
    await shot(page, `S27-${frame(info)}-day-removed`);
  });

  test("remove: the last app leaving shows the empty state", async ({ page }) => {
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read"], null)] });
    await hold(page, "s27-client-remove-client-chatgpt", 1500);
    await expect(page.getByTestId("s27-clients-empty")).toBeVisible({ timeout: 3000 });
  });

  test("remove: a refusal keeps the row and says so", async ({ page }, info) => {
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read"], null)], removeFails: true });
    await hold(page, "s27-client-remove-client-chatgpt", 1500);
    await expect(page.getByTestId("s27-client-failed-client-chatgpt")).toHaveText("Could not remove.");
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
    await expect(page.getByTestId("s27-client-remove-client-chatgpt")).toBeEnabled();
    await shot(page, `S27-${frame(info)}-day-remove-failed`);
  });

  test("keyboard: Space held on Remove works as a hold", async ({ page }, info) => {
    test.skip(phone(info));
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read"], null)] });
    await page.getByTestId("s27-client-remove-client-chatgpt").focus();
    await page.keyboard.down("Space");
    await page.waitForTimeout(1500);
    await page.keyboard.up("Space");
    await expect(page.getByTestId("s27-client-client-chatgpt")).toHaveCount(0, { timeout: 3000 });
  });

  test("access code: made once, shown once, then hidden with a Revoke", async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await member(page);
    await page.getByTestId("s27-mode-code").click();
    await expect(page.getByTestId("s27-mode-code")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("s27-steps")).toHaveCount(0);
    await expect(page.getByTestId("s27-code")).toHaveCount(0);
    await expect(page.locator("main .os-btn--primary")).toHaveCount(1);
    await page.getByTestId("s27-code-create").click();
    await expect(page.getByTestId("s27-code")).toHaveText("K7Q2-M9XD-4TPB");
    await expect(page.getByTestId("s27-code-once")).toHaveText("Shown once");
    await expect(page.getByTestId("s27-code-made")).toHaveText(/^Code made \d{2}:\d{2}Revoke$/);
    await page.getByTestId("s27-code-copy").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("K7Q2-M9XD-4TPB");
    await shot(page, `S27-${frame(info)}-day-code-shown`);
    // The code is on the page and nowhere else: not in storage, not in the address bar.
    const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]));
    expect(kept).not.toContain("K7Q2");
    // Leaving the screen and coming back hides it; the made code and its Revoke stay.
    await go(page, "/settings");
    await go(page, "/ai-apps");
    await page.getByTestId("s27-mode-code").click();
    await expect(page.getByTestId("s27-code")).toHaveCount(0);
    await expect(page.getByTestId("s27-code-made")).toContainText("Code made");
    await expect(page.getByTestId("s27-code-create")).toHaveCount(0);
    await shot(page, `S27-${frame(info)}-day-code-made`);
    await page.getByTestId("s27-code-revoke").click();
    await expect(page.getByTestId("s27-code-create")).toBeVisible();
    await expect(page.getByTestId("s27-code-made")).toHaveCount(0);
  });

  test("access code: a refusal says so", async ({ page }) => {
    await member(page, { createFails: true });
    await page.getByTestId("s27-mode-code").click();
    await page.getByTestId("s27-code-create").click();
    await expect(page.getByTestId("s27-code-failed")).toHaveText("Could not make a code.");
    await expect(page.getByTestId("s27-code-create")).toBeEnabled();
  });

  test("mode: arrow keys move the choice", async ({ page }) => {
    await member(page);
    await page.getByTestId("s27-mode-wallet").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("s27-mode-code")).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Home");
    await expect(page.getByTestId("s27-mode-wallet")).toHaveAttribute("aria-checked", "true");
  });

  test("empty: No AI apps yet, how it fills, and Copy", async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await member(page, { clients: [] });
    const empty = page.getByTestId("s27-clients-empty");
    await expect(empty).toContainText("No AI apps yet");
    await expect(empty).toContainText("Add the address in ChatGPT.");
    await empty.getByRole("button", { name: "Copy" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ADDRESS);
    await expect(page.locator("main .os-btn--primary")).toHaveCount(1);
    await shot(page, `S27-${frame(info)}-day-empty`);
  });

  test("loading: the final layout with a stand-in row of the final height", async ({ page }, info) => {
    await member(page, { listDelay: "never" });
    const loading = page.getByTestId("s27-clients-loading");
    await expect(loading).toBeVisible();
    await expect(page.getByTestId("s27-address")).toHaveText(ADDRESS);
    await expect(page.getByTestId("s27-tool-get_treasury")).toBeVisible();
    expect((await loading.locator(".ob-row").first().boundingBox())!.height).toBeGreaterThanOrEqual(phone(info) ? 64 : 56);
    await shot(page, `S27-${frame(info)}-day-loading`);
  });

  test("error: says what happened with Try again, and Try again reads again", async ({ page }, info) => {
    await member(page, { listFails: true });
    const error = page.getByTestId("s27-clients-error");
    await expect(error).toContainText("Could not read paired apps.");
    await expect(error.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByTestId("s27-address")).toHaveText(ADDRESS);
    await shot(page, `S27-${frame(info)}-day-error`);
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(error).toBeVisible();
  });

  test("stale: the list stays and a refresh that failed is said", async ({ page }, info) => {
    await member(page, { listFails: { after: 1 } });
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    const stale = page.getByTestId("s27-stale");
    await expect(stale).toContainText("Paired apps did not refresh.");
    await expect(stale.getByText("Stale")).toBeVisible();
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
    await shot(page, `S27-${frame(info)}-day-stale`);
  });

  test("watch only: address and tools stay, the paired apps need a wallet", async ({ page }, info) => {
    await page.addInitScript(() => {
      (window as unknown as { __mcpCase: unknown }).__mcpCase = {};
    });
    await open(page, "/ai-apps", { storage: { [SETTINGS]: settings(SERVER), [WATCH]: KEY } });
    await page.getByTestId("s27").waitFor();
    await expect(page.getByTestId("s27-address")).toHaveText(ADDRESS);
    await expect(page.getByTestId("s27-clients-locked")).toBeVisible();
    await expect(page.getByTestId("s27-connect")).toHaveAttribute("href", "/connect");
    await expect(page.getByTestId("s27-clients")).toHaveCount(0);
    await page.getByTestId("s27-mode-code").click();
    await expect(page.getByTestId("s27-code-create")).toBeDisabled();
    await shot(page, `S27-${frame(info)}-day-watch-only`);
  });

  test("no server: the page says it cannot read, and offers Settings", async ({ page }) => {
    await member(page, {}, { server: "", wallet: false });
    await expect(page.getByTestId("s27-no-server")).toContainText("Could not read paired apps.");
    await expect(page.getByTestId("s27-no-server").getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
    await expect(page.getByTestId("s27-address")).toHaveCount(0);
  });

  test("320 px and a 1.3 text scale: nothing clips or scrolls sideways", async ({ page }, info) => {
    test.skip(!phone(info));
    await page.setViewportSize({ width: 320, height: 640 });
    await member(page, { clients: [app("client-chatgpt", "ChatGPT", ["read", "write"], Date.now() - 120_000)] });
    await expect(page.getByTestId("s27-client-client-chatgpt")).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    expect(await lines(page, '[data-testid="s27-steps"] li:nth-child(3)')).toBe(1);
    // Lines of the label's own text (the button's height is its 44 px target, not its text).
    expect(await page.getByTestId("s27-mode-wallet").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
    })).toBe(1);
    expect(await lines(page, '[data-testid="s27-address"]')).toBeLessThanOrEqual(2);
    expect(await smallTargets(page)).toEqual([]);
    await shot(page, "S27-320-day-default");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      (document.querySelector("main") as HTMLElement).style.zoom = "1.3";
    });
    expect(await noSideways(page)).toBe(true);
    await shot(page, "S27-390-day-scale130");
  });
});
