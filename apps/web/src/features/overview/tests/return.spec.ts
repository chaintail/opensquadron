import { expect, test, type Page } from "@playwright/test";
import { multisigPda } from "@opensquadron/txcheck";
import { FOUNDER, SECOND, THIRD } from "../../create/e2e/constants.ts";
import { expectReadable } from "../../../../e2e/support/readability.ts";

const harness = "/src/features/overview/tests/harness.html";
const squad = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const wallet = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const other = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const send = "opensquadron.send.pending.v1:Mainnet:" + squad;
const swap = "opensquadron.swap.pending.v1." + squad + "." + wallet;
const settings = "opensquadron.settings.v1";
const pair = { rpcPrimary: "https://alpha.example.org", rpcSecondary: "https://beta.example.net" };
const signature = "1".repeat(63) + "2";
const record = (index: string) => JSON.stringify({ index, signature, lastValidBlockHeight: 200 });
const max = "18446744073709551615";

test.beforeEach(async ({ context }) => {
  await context.route(/^https?:\/\/(?!localhost:)/, route => route.abort());
});

async function open(page: Page, local: Record<string, string> = {}, state = "default", legacy: Record<string, string> = {}) {
  await page.addInitScript(({ local, legacy }) => {
    for (const [key, value] of Object.entries(local)) localStorage.setItem(key, value);
    for (const [key, value] of Object.entries(legacy)) sessionStorage.setItem(key, value);
  }, { local, legacy });
  await page.goto(`${harness}?state=${state}`);
  await expect(page.getByTestId("s05")).toBeVisible();
  if (state === "default") await expect(page.getByRole("heading", { name: "Needs you" })).toBeVisible();
}

/** Another tab at the same origin, without an app, wallet or storage listeners. */
async function sibling(page: Page) {
  const tab = await page.context().newPage();
  const url = new URL("/receipt-tab", page.url()).href;
  await tab.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Receipt test</title>" }));
  await tab.goto(url);
  return tab;
}

test("the shortcut reveals no signature, loads no signing engine and opens the real Send status check by keyboard", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" || r.url().includes("/send/engine.ts")) requests.push(r.method());
  });
  await open(page, { [send]: record("17") });
  const saved = page.getByTestId("resume-local");
  await expect(saved).toContainText("Saved here. Status unknown.");
  await expect(saved).toContainText("Proposal #17");
  await expect(saved.locator("a")).toHaveCount(1);
  expect(await saved.evaluate(el => el.outerHTML)).not.toContain(signature);
  const link = page.getByTestId("resume-send");
  await expect(link).toHaveAttribute("href", "/s/" + squad + "/send");
  await link.focus();
  await expect(link).toBeFocused();
  expect(requests).toEqual([]);
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("s07-recovery");
  await expect(panel).toContainText("proposal #17", { timeout: 20_000 });
  await expect(panel.getByRole("button", { name: "Check status" })).toBeVisible();
  await expect(saved).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), send)).toBe(record("17"));
  await page.evaluate(key => localStorage.removeItem(key), send);
  await page.goBack();
  await expect(page.getByTestId("s05")).toBeVisible();
  await expect(saved).toHaveCount(0);
});

test("a second tab can create, replace and clear a receipt while Overview is open", async ({ page }) => {
  await open(page, { [send.replace(squad, other)]: record("35"), [send.replace("Mainnet", "Devnet")]: record("70") });
  const tab = await sibling(page);
  const saved = page.getByTestId("resume-local");
  await expect(saved).toHaveCount(0);
  const save = (index: string) => tab.evaluate(({ key, data }) => localStorage.setItem(key, data), { key: send, data: record(index) });
  await save("21");
  await expect(saved).toContainText("Proposal #21");
  await save("22");
  await expect(saved).toContainText("Proposal #22");
  await tab.evaluate(key => localStorage.removeItem(key), send);
  await expect(saved).toHaveCount(0);
  await save("23");
  await expect(saved).toContainText("Proposal #23");
  await tab.evaluate(() => localStorage.clear());
  await expect(saved).toHaveCount(0);
  await tab.close();
});

test("changing networks and navigating to another squadron replace the lookup scope", async ({ page }) => {
  const devnet = send.replace("Mainnet", "Devnet");
  await open(page, { [send]: record("41"), [devnet]: record("42"), [devnet.replace(squad, other)]: record("43") });
  const link = page.getByTestId("resume-send");
  await expect(link).toContainText("Proposal #41");
  const tab = await sibling(page);
  await tab.evaluate(key => localStorage.setItem(key, JSON.stringify({ network: "devnet" })), settings);
  await expect(link).toContainText("Proposal #42");
  await page.evaluate(next => {
    history.pushState(null, "", "/s/" + next);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, other);
  await expect(link).toContainText("Proposal #43");
  await expect(link).toHaveAttribute("href", "/s/" + other + "/send");
  await tab.close();
});

test("a legacy Send receipt survives failed reads and corrupt or inaccessible storage stays private", async ({ page }) => {
  await open(page, {}, "unread", { [send]: record("11") });
  const saved = page.getByTestId("resume-local");
  await expect(saved).toContainText("Proposal #11");
  await expect(page.getByTestId("s05-error")).toBeVisible();
  const corrupt = JSON.stringify({ index: "39", signature, lastValidBlockHeight: 4, destination: "https://untrusted.invalid" });
  await page.evaluate(({ key, corrupt, fake }) => {
    localStorage.setItem(key, corrupt);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: fake }));
  }, { key: send, corrupt, fake: record("99") });
  await expect(saved).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), send)).toBe(corrupt);
  await page.evaluate(key => {
    localStorage.removeItem(key);
    window.dispatchEvent(new Event("pageshow"));
  }, send);
  await expect(saved).toContainText("Proposal #11");
  await page.evaluate(key => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function(k) {
      if (k === key) throw new DOMException("Site storage blocked", "SecurityError");
      return get.call(this, k);
    };
    window.dispatchEvent(new Event("focus"));
  }, send);
  await expect(saved).toHaveCount(0);
  await expect(page.getByTestId("s05-error")).toBeVisible();
});

test("only a mainnet creator with a working pair can return to the Swap status check", async ({ page }) => {
  await open(page, { [swap]: record("33"), [settings]: JSON.stringify({ ...pair, network: "devnet" }) });
  const tab = await sibling(page);
  const link = page.getByTestId("resume-swap");
  await expect(link).toHaveCount(0);
  await tab.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: settings, value: JSON.stringify(pair) });
  await expect(link).toContainText("Proposal #33");
  await expect(link).toHaveAttribute("href", "/s/" + squad + "/swap");
  await link.click();
  await expect(page.getByRole("button", { name: "Check status" })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".swap-notice").first()).toContainText("Proposal #33");
  expect(await page.evaluate(key => localStorage.getItem(key), swap)).toBe(record("33"));
  await tab.close();
});

test("a corrupt or session-only Swap record is never promoted", async ({ page }) => {
  const corrupt = JSON.stringify({ ...JSON.parse(record("23")), index: "1/elsewhere" });
  await open(page, { [swap]: corrupt, [settings]: JSON.stringify(pair) }, "default", { [swap]: record("22") });
  const link = page.getByTestId("resume-swap");
  await expect(link).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), swap)).toBe(corrupt);
  await page.evaluate(key => {
    localStorage.removeItem(key);
    document.dispatchEvent(new Event("visibilitychange"));
  }, swap);
  await expect(link).toHaveCount(0);
});

test("swap records follow the active wallet and disappear on disconnect", async ({ page }) => {
  await open(page, { [swap]: record("31"), [swap.replace(wallet, other)]: record("32"), [settings]: JSON.stringify(pair) });
  const link = page.getByTestId("resume-swap");
  await expect(link).toContainText("Proposal #31");
  await page.evaluate(next => window.__s05.changeAccount!(next), other);
  await expect(link).toContainText("Proposal #32");
  await page.evaluate(() => window.__s05.changeAccount!(null));
  await expect(link).toHaveCount(0);
});

test("an early Wallet Standard change event hides the previous record before the adapter catches up", async ({ page }) => {
  await open(page, { [swap]: record("31"), [settings]: JSON.stringify(pair) });
  const link = page.getByTestId("resume-swap");
  await expect(link).toContainText("Proposal #31");
  await page.evaluate(next => window.__s05.changeAccount!(next, true), other);
  await expect(link).toHaveCount(0);
});

test("watching a creator cannot reveal their swap and a device receipt makes no claim about the viewer", async ({ page }) => {
  await open(page, { [swap]: record("31"), [send]: record("32"), [settings]: JSON.stringify(pair) }, "watch-key");
  await expect(page.getByTestId("resume-swap")).toHaveCount(0);
  await expect(page.getByTestId("resume-send")).toContainText("Proposal #32");
  await expect(page.getByTestId("resume-local")).not.toContainText(/you|sent|paid|confirmed|failed/i);
});

const created = multisigPda(SECOND);
const creationKey = "opensquadron.creation.v1.mainnet-beta." + FOUNDER;
const creation = {
  network: "mainnet-beta", creator: FOUNDER, multisig: created, createKey: SECOND, signature,
  lastValidBlockHeight: 200, slot: 10, label: "Private label",
};

async function visitCreation(page: Page) {
  await page.evaluate(next => {
    history.pushState(null, "", "/s/" + next);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, created);
  await expect(page).toHaveURL("/s/" + created);
}

test("watching the exact founder address never reveals a creation receipt", async ({ page }) => {
  await open(page, { [creationKey]: JSON.stringify(creation), "opensquadron.watch.v1": FOUNDER }, "watch");
  await expect(page.getByTestId("s05-needs")).toContainText("Watching only");
  await visitCreation(page);
  await expect(page.getByTestId("resume-local")).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), creationKey)).toBe(JSON.stringify(creation));
});

test("a creation receipt opens the existing review at /create and survives Back when the squadron is unreadable", async ({ page, isMobile }) => {
  const early: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" || /\/create\/(engine|recovery|send|CreateScreen)\.tsx?/.test(request.url())) early.push(request.method());
  });
  const value = JSON.stringify(creation);
  await open(page, { [creationKey]: value, [settings]: JSON.stringify(pair) }, "unread&wallet=" + FOUNDER);
  const link = page.getByTestId("resume-create");
  await expect(link).toHaveCount(0);
  await visitCreation(page);
  await expect(page.getByTestId("s05-error")).toBeVisible();
  await expect(link).toHaveAttribute("href", "/create");
  await expect(link).toContainText("Squadron creation");
  await expect(link).toContainText("Saved here. Status unknown.");
  await expect(link).toContainText("Review setup");
  for (const text of [signature, FOUNDER, creation.label, SECOND, created]) expect(await link.evaluate(el => el.outerHTML)).not.toContain(text);
  const group = page.getByTestId("resume-local");
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect((await expectReadable(group)).targets).toBe(1);
    expect(await group.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(early).toEqual([]);
  if (isMobile) await link.tap();
  else {
    await link.focus();
    await page.keyboard.press("Enter");
  }
  await expect(page).toHaveURL(/\/create$/);
  const review = page.getByTestId("s04-pending");
  await expect(review).toContainText(creation.label, { timeout: 20_000 });
  await expect(review.getByTestId("s04-result-address")).toContainText(created);
  await expect(review.getByTestId("s04-check-status")).toBeEnabled();
  await expect(page.getByTestId("s04-create")).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), creationKey)).toBe(value);
  await page.goBack();
  await expect(link).toBeVisible();
  await page.evaluate(key => {
    localStorage.removeItem(key);
    window.dispatchEvent(new Event("pageshow"));
  }, creationKey);
  await expect(group).toHaveCount(0);
});

test("a creation receipt requires the current wallet, matching network and the actual derived address", async ({ page }) => {
  const key = creationKey.replace("mainnet-beta", "devnet");
  const value = JSON.stringify({ ...creation, network: "devnet" });
  const wrongPda = JSON.stringify({ ...creation, createKey: THIRD });
  await open(page, { [creationKey]: wrongPda, [key]: value }, "unread&wallet=" + FOUNDER);
  await visitCreation(page);
  const link = page.getByTestId("resume-create");
  await expect(link).toHaveCount(0);
  const tab = await sibling(page);
  await tab.evaluate(k => localStorage.setItem(k, JSON.stringify({ network: "devnet" })), settings);
  await expect(link).toBeVisible();
  await link.click();
  const review = page.getByTestId("s04-pending");
  await expect(review).toContainText("Devnet", { timeout: 20_000 });
  await expect(review.locator('a[href="/settings"]')).toBeVisible();
  await expect(review.getByTestId("s04-check-status")).toHaveCount(0);
  await page.goBack();
  await expect(link).toBeVisible();
  await page.evaluate(next => window.__s05.changeAccount!(next), THIRD);
  await expect(link).toHaveCount(0);
  await page.evaluate(next => window.__s05.changeAccount!(next), FOUNDER);
  await expect(link).toBeVisible();
  await tab.evaluate(k => localStorage.removeItem(k), key);
  await expect(link).toHaveCount(0);
  await tab.evaluate(({ key, value }) => localStorage.setItem(key, value), { key, value });
  await expect(link).toBeVisible();
  await page.evaluate(next => window.__s05.changeAccount!(next, true), THIRD);
  await expect(link).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), creationKey)).toBe(wrongPda);
  await tab.close();
});

for (const colorScheme of ["dark", "light"] as const) test(`one readable local group handles two records at every width in ${colorScheme}`, async ({ page, isMobile }) => {
  await page.emulateMedia({ colorScheme });
  await open(page, { [send]: record(max), [swap]: record("12"), [settings]: JSON.stringify(pair) });
  const group = page.getByTestId("resume-local");
  await expect(group).toHaveCount(1);
  await expect(group.locator("a")).toHaveCount(2);
  await expect(page.getByTestId("resume-send")).toContainText("#" + max);
  for (const width of isMobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    const surface = await expectReadable(group);
    expect(surface.targets).toBe(2);
    expect(await group.evaluate(el => {
      const [send, swap] = Array.from(el.querySelectorAll("a"), child => child.getBoundingClientRect());
      return send!.bottom <= swap!.top && document.documentElement.scrollWidth <= innerWidth;
    })).toBe(true);
    await page.emulateMedia({ colorScheme: colorScheme === "light" ? "dark" : "light" });
    await expectReadable(group);
    await page.emulateMedia({ colorScheme });
  }
});
