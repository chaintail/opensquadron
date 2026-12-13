import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { connectWallet, go, open, smallTargets } from "../../connect/e2e/harness/open.ts";
import { NEXT_KEY, WALLET_KEY } from "../../connect/e2e/harness/wallet.ts";
import { PROBE_ACCOUNT } from "../probe.ts";

const settingsKey = "opensquadron.settings.v1";
const storage = (patch: object = {}) => ({
  [settingsKey]: JSON.stringify({
    version: 1, network: "mainnet-beta", serverUrl: "", rpcPrimary: null, rpcSecondary: null,
    explorer: "solscan", theme: "day", ...patch,
  }),
});
const sheet = (page: Page) => page.getByRole("dialog", { name: "Help and setup", exact: true });

async function geometry(page: Page) {
  await expect(sheet(page)).toBeVisible();
  expect(await smallTargets(page, ".s02-topics")).toEqual([]);
  const clipped = await sheet(page).evaluate((el) => {
    const candidates = [document.documentElement, el, ...el.querySelectorAll<HTMLElement>(
      ".os-sheet__panel, .s02-topic, .s02-topic :is(button, a, p, bdi)",
    )];
    return candidates.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className || node.tagName);
  });
  expect(clipped).toEqual([]);
}

async function capture(page: Page, name: string) {
  if (!process.env.SETUP_REVIEW_DIR) return;
  await expect(sheet(page)).toHaveAttribute("data-settled", "true");
  await sheet(page).locator(".os-sheet__panel").screenshot({
    path: process.env.SETUP_REVIEW_DIR + "/" + name + ".png", scale: "css",
  });
}

for (const theme of ["day", "night"]) {
  test("guide is legible and keyboard accessible in " + theme, async ({ page }, info) => {
    await open(page, "/settings", {
      storage: { ...storage({ theme }), "opensquadron.watch.v1": WALLET_KEY },
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const original = await page.evaluate(key => localStorage.getItem(key), settingsKey);
    const sizes = [page.viewportSize()!];
    if (info.project.name === "phone") sizes.push({ width: 320, height: 640 });
    for (const size of sizes) {
      await page.setViewportSize(size);
      const trigger = page.getByTestId("s02-help");
      await expect(trigger).toBeInViewport();
      if (size.width === 320 && theme === "day" && process.env.SHOTS_DIR) {
        await page.screenshot({ path: process.env.SHOTS_DIR + "/settings-320-day.png", scale: "css" });
      }
      await trigger.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/settings\?help=setup$/);
      await expect(page.getByTestId("s02-help-sheet")).toBeVisible();
      await expect(page.getByTestId("s02-help-access")).toContainText("Watch only");
      await expect(page.getByTestId("s02-help-rpc")).toContainText("Mainnet · One provider set");
      await expect(page.getByTestId("s02-help-server")).toContainText("No server set");
      if (size.width === 1280 && theme === "day") await capture(page, "desktop-day");
      for (const topic of ["access", "rpc", "server"]) {
        const control = page.getByTestId("s02-help-" + topic);
        await control.focus();
        await page.keyboard.press("Space");
        await expect(control).toHaveAttribute("aria-expanded", "true");
        await expect(sheet(page).locator("[aria-expanded=true]")).toHaveCount(1);
        await geometry(page);
        if (topic === "access") {
          await expect(page.getByTestId("s02-help-key")).toHaveText(WALLET_KEY);
          if (size.width === 320 && theme === "night") await capture(page, "watch-320-night");
        }
      }
      await expect(sheet(page)).toContainText("voting rights");
      await page.keyboard.press("Escape");
      await expect(page).toHaveURL(/\/settings$/);
      await expect(sheet(page)).toBeHidden();
      await expect(trigger).toBeFocused();
    }
    expect(await page.evaluate(key => localStorage.getItem(key), settingsKey)).toBe(original);
  });
}

test("direct links never submit a test, change network or choose a wallet", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", r => { if (r.method() === "POST" || new URL(r.url()).hostname === "untrusted.invalid") requests.push(r.method()); });
  await open(page, "/settings?help=rpc&serverUrl=https://untrusted.invalid&test=1&network=devnet");
  await expect(page.getByTestId("s02-help-rpc")).toContainText("Mainnet · One provider set");
  await expect(page.getByTestId("s02-help-test")).toHaveCount(0);
  await page.getByTestId("s02-help-edit").click();
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByTestId("s02-edit-url")).toHaveValue("");
  await page.keyboard.press("Escape");
  await go(page, "/settings?help=access");
  await expect(page.getByTestId("s02-help-access")).toContainText("No wallet connected");
  await page.getByTestId("s02-help-connect").click();
  await expect(page).toHaveURL(/\/connect$/);
  expect(requests).toEqual([]);
});

test("guide follows wallet changes without prompting for a signature", async ({ page }) => {
  await open(page, "/connect", { wallets: ["Phantom"] });
  await connectWallet(page);
  await go(page, "/settings?help=access");
  await expect(page.getByTestId("s02-help-key")).toHaveText(WALLET_KEY);
  await expect(sheet(page)).toContainText("Check Members");
  await page.evaluate(() => window.__changeKey.Phantom!());
  await expect(page.getByTestId("s02-help-key")).toHaveText(NEXT_KEY);
  await expect(page.getByTestId("member-sign-in")).toHaveCount(0);
});

test("configured endpoints stay private and rate-limit recovery shares one explicit test", async ({ page }, info) => {
  const a = "https://a.example.com/private-key?token=secret";
  const b = "https://b.example.org/private-key?token=secret";
  const calls: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && (r.url() === a || r.url() === b)) {
      const { method, params } = r.postDataJSON();
      calls.push(method + "/" + params[0][0]);
    }
  });
  await open(page, "/settings?help=rpc", {
    storage: storage({ network: "devnet", rpcPrimary: a, rpcSecondary: b }),
    rpc: { "a.example.com": { slot: 123 }, "b.example.org": { slot: 124 } },
  });
  await page.route("https://b.example.org/**", route => route.request().method() === "POST"
    ? route.fulfill({ status: 429, headers: { "access-control-allow-origin": "*" } }) : route.fallback());
  await expect(page.getByTestId("s02-help-rpc")).toContainText("Devnet · Two providers set");
  expect(calls).toEqual([]);
  await page.getByTestId("s02-help-test").click();
  await expect(sheet(page)).toContainText("Endpoint 2 rate limited");
  expect(calls).toEqual(Array(2).fill("getMultipleAccounts/" + PROBE_ACCOUNT));
  await geometry(page);
  if (info.project.name === "phone") await capture(page, "rate-limit-390-day");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s02-rpc-result")).toContainText("Endpoint 2 rate limited");
  expect(await smallTargets(page, ".ob-check-rpc")).toEqual([]);
  await page.getByTestId("s02-rpc-help").click();
  await expect(page.getByTestId("s02-help-edit")).toHaveText("Edit endpoint 2");
  expect(calls).toHaveLength(2);
  expect(await page.getByTestId("s02").evaluate(el => el.outerHTML)).not.toMatch(/private-key|secret/);
  await page.unroute("https://b.example.org/**");
  await page.getByTestId("s02-help-test").click();
  await expect(sheet(page)).toContainText("Last test matched");
  expect(calls).toHaveLength(4);
  await page.getByTestId("s02-help-network").click();
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByRole("combobox", { name: "Network" })).toHaveValue("devnet");
});

test("refused browser access names the endpoint without showing server data or changing settings", async ({ page }) => {
  const a = "https://a.example.com/private-key?token=secret";
  const b = "https://b.example.org";
  const original = storage({ network: "mainnet-beta", rpcPrimary: a, rpcSecondary: b });
  await open(page, "/settings?help=rpc", {
    storage: original,
    rpc: { "a.example.com": { slot: 123 }, "b.example.org": { slot: 124 } },
  });
  let calls = 0;
  let refuse = true;
  await page.route("https://a.example.com/**", route => {
    if (route.request().method() !== "POST") return route.fallback();
    calls++;
    return refuse ? route.fulfill({
      status: 403, body: "Blocked origin. private-key?token=secret",
      headers: { "access-control-allow-origin": "*" },
    }) : route.fallback();
  });
  await expect(page.getByTestId("s02-help-rpc")).toContainText("Two providers set");
  expect(calls).toBe(0);
  await page.getByTestId("s02-help-test").click();
  await expect(sheet(page)).toContainText("Endpoint 1 refused access");
  await expect(sheet(page)).toContainText("browser requests");
  await expect(page.getByTestId("s02-help-edit")).toHaveText("Edit endpoint 1");
  await geometry(page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s02-rpc-result")).toContainText("Endpoint 1 refused access");
  await page.getByTestId("s02-rpc-help").click();
  expect(await page.getByTestId("s02").evaluate(el => el.outerHTML)).not.toMatch(/Blocked origin|private-key|secret/);
  expect(calls).toBe(1);
  refuse = false;
  await page.getByTestId("s02-help-test").click();
  await expect(sheet(page)).toContainText("Last test matched");
  expect(calls).toBe(2);
  expect(await page.evaluate(key => localStorage.getItem(key), settingsKey)).toBe(original[settingsKey]);
});

test("before a second provider is configured a single test diagnoses access but never grants verification", async ({ page }) => {
  const storageState = storage({ rpcPrimary: "https://a.example.com/private-key?token=secret" });
  const methods: string[] = [];
  let denied = true;
  await open(page, "/settings?help=rpc&test=1", {
    storage: storageState, rpc: { "a.example.com": { slot: 123 } },
  });
  await page.route("https://a.example.com/**", route => {
    if (route.request().method() !== "POST") return route.fallback();
    methods.push(route.request().postDataJSON().method);
    return denied ? route.fulfill({ status: 403, headers: { "access-control-allow-origin": "*" } }) : route.fallback();
  });
  const edit = page.getByTestId("s02-help-edit");
  await expect(edit).toHaveText("Set up endpoint 2");
  expect(methods).toEqual([]);
  await page.getByTestId("s02-help-primary-test").click();
  await expect(sheet(page)).toContainText("Endpoint 1 refused access");
  await expect(edit).toHaveText("Edit endpoint 1");
  expect(methods).toEqual(["getMultipleAccounts"]);
  await geometry(page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s02-primary-edit")).toBeVisible();
  expect(await page.getByTestId("s02").evaluate(el => el.outerHTML)).not.toMatch(/private-key|secret/);
  denied = false;
  await page.getByTestId("s02-primary-test").click();
  const result = page.getByTestId("s02-rpc-result");
  await expect(result).toContainText("Endpoint 1 responded");
  await expect(result).toContainText("Add a second provider");
  await expect(page.getByTestId("s02-rpc-test")).toHaveCount(0);
  expect(methods).toEqual(["getMultipleAccounts", "getMultipleAccounts"]);
  await expect(page.getByTestId("s02-rpc-setup")).toBeVisible();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 830 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await smallTargets(page, ".ob-check-rpc")).toEqual([]);
  }
  expect(await page.evaluate(key => localStorage.getItem(key), settingsKey)).toBe(storageState[settingsKey]);
});

test("an incoming help link returns keyboard focus to its visible settings control", async ({ page }, info) => {
  await open(page, "/settings?help=server", { storage: storage() });
  const topic = page.getByTestId("s02-help-server");
  const trigger = page.getByTestId("s02-help");
  await expect(topic).toHaveAttribute("aria-expanded", "true");
  if (info.project.name === "phone") await sheet(page).getByRole("button", { name: "Close", exact: true }).tap();
  else await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toBeInViewport({ ratio: 1 });
  expect(await trigger.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);

  await page.keyboard.press("Enter");
  await expect(sheet(page)).toBeVisible();
  await page.getByTestId("s02-help-rpc").press("Enter");
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("help hands focus to the active editor or destination without a late reset", async ({ page }) => {
  await open(page, "/settings?help=server", { storage: storage() });
  await page.getByTestId("s02-help-server-settings").press("Enter");
  const server = page.getByTestId("s02-server-url");
  await server.focus();
  await expect(page.getByTestId("s02-help-sheet")).toBeHidden();
  await expect(server).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s02-server-sheet")).toBeHidden();

  await page.getByTestId("s02-help").press("Enter");
  await page.getByTestId("s02-help-rpc").press("Enter");
  await page.getByTestId("s02-help-edit").press("Enter");
  const endpoint = page.getByTestId("s02-edit-url");
  await endpoint.focus();
  await expect(page.getByTestId("s02-help-sheet")).toBeHidden();
  await expect(endpoint).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s02-edit")).toBeHidden();

  await page.getByTestId("s02-help").press("Enter");
  await page.getByTestId("s02-help-access").press("Enter");
  await page.getByTestId("s02-help-connect").press("Enter");
  await expect(page).toHaveURL(/\/connect$/);
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByTestId("s01")).toBeVisible();
  await expect(page.getByRole("main")).toBeFocused();
});
