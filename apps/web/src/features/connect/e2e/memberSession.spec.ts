/** Full app with a disposable Ed25519 wallet. Every external route is blocked, including Telegram. */
import { generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { test, expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { decodeBase58 } from "../../../app/address.ts";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { base58, walletScript } from "./harness/wallet.ts";
import { connectWallet, go } from "./harness/open.ts";

const manual = "11111111111111111111111111111111";
const bot = "OfflineFixtureBot";
const endpoint = "/v1/notify/telegram";
type Scenario = "normal" | "off" | "disabled" | "custom" | "unsupported" | "wrongNetwork" | "waiting" | "lost" | "denied";

async function app(page: Page, baseURL: string, scenario: Scenario = "normal") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const bytes = [...Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")];
  const wallet = base58(bytes);
  const token = randomBytes(32).toString("base64url");
  const ticket = randomBytes(24).toString("base64url");
  const code = "10825582";
  const origin = new URL(baseURL).origin;
  const gate = Promise.withResolvers<void>();
  const stats = { signed: 0, proofs: 0, checks: 0, starts: 0, confirmed: 0, revoked: 0, cancelled: 0, external: 0 };
  let message = "";
  let events: string[] = [];
  let linked = false, registered = scenario === "disabled", verified = false;
  let expiresAt = 0;
  const capability = scenario === "disabled" ? { available: false } : scenario === "off"
    ? { available: false, management: false } : { available: true, username: bot };
  await page.exposeFunction("__memberProof", async (input: number[]) => {
    const body = Buffer.from(input);
    const text = body.toString();
    const required = new URL(baseURL).host + " wants you to sign in with your Solana account:\n" + wallet + "\n\n";
    if (!text.startsWith(required) || !text.includes("\nURI: " + origin + "/\nVersion: 1\nChain ID: mainnet\n") ||
      !/\nNonce: [a-f0-9]{32}\n/.test(text) || !text.endsWith("Z")) throw new Error("Unexpected test sign request");
    message = text;
    stats.signed++;
    if (scenario === "waiting") await gate.promise;
    if (scenario === "denied") throw new Error("Fixture wallet declined without signing");
    return [...sign(null, body, privateKey)];
  });
  await page.addInitScript(walletScript(["Phantom"], scenario === "unsupported" ? undefined : bytes));
  await page.addInitScript(({ key, scenario }) => {
    localStorage.setItem(key, JSON.stringify({
      version: 1, network: "mainnet-beta", explorer: "solscan", theme: scenario === "disabled" ? "night" : "day",
      serverUrl: scenario === "custom" ? "https://custom.invalid" : location.origin,
      rpcPrimary: "https://test-vault-a.invalid", rpcSecondary: "https://test-vault-b.invalid",
    }));
    document.cookie = "ambient=forbidden; Path=/; SameSite=Strict";
  }, { key: STORAGE_KEY, scenario });
  await page.context().route("**/*", async route => {
    const request = route.request(), url = new URL(request.url()), method = request.method();
    const path = url.pathname;
    if (["test-vault-a.invalid", "test-vault-b.invalid"].includes(url.hostname)) {
      const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" };
      if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (method !== "POST" || request.postDataJSON().method !== "getGenesisHash") return route.abort();
      return route.fulfill({ headers, json: { jsonrpc: "2.0", id: request.postDataJSON().id,
        result: scenario === "wrongNetwork" ? GENESIS_HASH.devnet : GENESIS_HASH["mainnet-beta"] } });
    }
    if (url.origin !== origin) {
      stats.external++;
      return route.abort();
    }
    if (!path.startsWith("/v1/")) return route.continue();
    const headers = await request.allHeaders();
    expect(Boolean(headers.cookie || headers.referer)).toBe(false);
    const body = request.postData() ? request.postDataJSON() : {};
    if (path === endpoint + "/availability") {
      expect(Boolean(headers.authorization)).toBe(false);
      return route.fulfill({ json: capability });
    }
    if (path === "/v1/session") {
      expect(Boolean(headers.authorization)).toBe(false);
      expect(body.address === wallet && body.message === message).toBe(true);
      expect(verify(null, Buffer.from(message), publicKey, decodeBase58(body.signature)!)).toBe(true);
      stats.proofs++;
      return route.fulfill({ json: { token, address: wallet, expiresAt: Date.parse(message.split("Expiration Time: ")[1]!) } });
    }
    expect(headers.authorization === "Bearer " + token).toBe(true);
    expect((body.multisig ?? url.searchParams.get("multisig")) === manual).toBe(true);
    const status = () => ({ ...capability, wallet, multisig: manual, registered, linked, events: linked ? events : [] });
    if (path === endpoint && method === "GET") {
      stats.checks++;
      return route.fulfill({ json: status() });
    }
    if (path === endpoint && method === "DELETE") {
      stats.revoked++;
      linked = registered = false;
      return route.fulfill({ status: 204 });
    }
    if (path === endpoint + "/link" && method === "POST") {
      stats.starts++;
      expiresAt = Date.now() + 120_000;
      events = body.events;
      expect(events).not.toContain("position.health");
      return route.fulfill({ status: 201, json: { wallet, multisig: manual, events, ticket, expiresAt,
        botUrl: "https://t.me/" + bot + "?start=" + ticket } });
    }
    expect(body.ticket === ticket).toBe(true);
    if (path === endpoint + "/link" && method === "DELETE") {
      stats.cancelled++;
      return route.fulfill({ status: 204 });
    }
    if (path === endpoint + "/verify" && method === "POST") {
      if (body.code !== code) return route.fulfill({ status: 400, json: { error: { code: "PAIRING_CODE" } } });
      verified = true;
      return route.fulfill({ json: { verified, wallet, multisig: manual, events, expiresAt } });
    }
    if (path === endpoint + "/confirm" && method === "POST") {
      expect(verified && body.consent === true).toBe(true);
      expect(body.events).toEqual(events);
      stats.confirmed++;
      linked = registered = true;
      if (scenario === "lost") return route.abort("failed");
      return route.fulfill({ status: 201, json: status() });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/connect");
  await connectWallet(page);
  await go(page, "/notifications");
  await expect(page.getByTestId("s26-telegram")).toBeVisible();
  return { stats, wallet, token, ticket, code, gate, message: () => message };
}

async function fits(page: Page, context: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(await context.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await context.locator("button:not([role=switch]), a[href]").evaluateAll(buttons => buttons.filter(el => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && (box.width < 43 || box.height < 43);
  }).map(el => el.textContent))).toEqual([]);
}

async function hold(page: Page) {
  const button = page.getByTestId("member-sign-hold");
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.down("Space");
  try { await expect(button).toHaveCount(0); }
  finally { await page.keyboard.up("Space"); }
}

async function signIn(page: Page) {
  await page.getByTestId("telegram-sign-in").click();
  const sheet = page.getByTestId("member-sign-in");
  await expect(sheet).toBeVisible();
  await fits(page, sheet);
  await hold(page);
  await expect(page.getByRole("combobox", { name: "Squadron" })).toBeVisible();
}

async function pick(page: Page) {
  await page.getByRole("combobox", { name: "Squadron" }).selectOption("manual");
  await page.getByRole("textbox", { name: "Squadron address", exact: true }).fill(manual);
  await page.getByRole("button", { name: "Check this address" }).click();
  await expect(page.getByTestId("telegram-status")).toBeVisible();
}

async function pair(page: Page, code: string) {
  await page.getByRole("button", { name: "Set up Telegram" }).click();
  const sheet = page.getByTestId("telegram-setup");
  await expect(sheet.getByRole("switch")).toHaveCount(4);
  await sheet.getByRole("switch", { name: "Approval" }).click();
  await sheet.getByRole("button", { name: "Get a private link" }).click();
  const link = page.getByTestId("telegram-open");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect((await link.getAttribute("href"))?.startsWith("https://t.me/" + bot + "?start=")).toBe(true);
  await fits(page, sheet);
  await page.getByLabel("Eight-digit code").fill(code);
  await page.getByRole("button", { name: "Verify code" }).click();
}

test("review, hold, private code, consent and revocation require separate actions", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!);
  await page.getByTestId("telegram-sign-in").click();
  const review = page.getByTestId("member-sign-in");
  await review.locator("summary").click();
  const exact = await review.locator("pre").innerText();
  expect(exact).toContain(f.wallet);
  await fits(page, review);
  await review.locator("summary").click();
  await page.getByTestId("member-sign-hold").click();
  expect(f.stats.signed).toBe(0);
  await hold(page);
  await expect(page.getByRole("combobox", { name: "Squadron" })).toBeVisible();
  expect(f.message() === exact).toBe(true);
  expect(f.stats.proofs).toBe(1);
  await pick(page);
  await pair(page, "00000000");
  await expect(page.getByRole("alert")).toContainText("didn’t match");
  await page.getByLabel("Eight-digit code").fill(f.code);
  await page.getByRole("button", { name: "Verify code" }).click();
  const sheet = page.getByTestId("telegram-setup");
  await expect(sheet).toContainText("Private chat verified");
  await expect(sheet).toContainText("New proposal · Unlocked to execute · Executed");
  await fits(page, sheet);
  expect(f.stats.confirmed).toBe(0);
  const confirm = sheet.getByRole("button", { name: "Turn on alerts" });
  await expect(confirm).toBeDisabled();
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }));
  expect([f.token, f.code, f.ticket, f.message()].some(secret => stored.includes(secret))).toBe(false);
  await sheet.getByRole("checkbox").check();
  await confirm.click();
  await expect(page.getByTestId("telegram-status")).toContainText("Alerts on");
  expect(f.stats.confirmed).toBe(1);
  await page.getByRole("button", { name: "Turn off alerts" }).click();
  expect(f.stats.revoked).toBe(0);
  await page.getByRole("button", { name: "Remove Telegram alerts" }).click();
  await expect(page.getByTestId("telegram-status")).toContainText("Alerts off");
  expect(f.stats.revoked).toBe(1);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByTestId("telegram-sign-in")).toBeVisible();
  await expect(page.getByTestId("telegram-status")).toHaveCount(0);
  expect(f.stats.external).toBe(0);
});

test("discarding a pending link cancels it, and changing accounts closes the grant", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!);
  await signIn(page);
  await pick(page);
  await page.getByRole("button", { name: "Set up Telegram" }).click();
  await page.getByRole("button", { name: "Get a private link" }).click();
  await expect(page.getByTestId("telegram-open")).toBeVisible();
  await page.getByTestId("telegram-setup").getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => f.stats.cancelled).toBe(1);
  await page.evaluate(() => window.__changeKey.Phantom!());
  await expect(page.getByTestId("telegram-sign-in")).toBeVisible();
  await expect(page.getByTestId("telegram-status")).toHaveCount(0);
  expect(f.stats.confirmed).toBe(0);
});

test("losing the final response checks actual server state without a duplicate enrollment", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!, "lost");
  await signIn(page);
  await pick(page);
  await pair(page, f.code);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Turn on alerts" }).click();
  await expect(page.getByRole("alert")).toContainText("may have received");
  await page.getByRole("button", { name: "Check current settings" }).click();
  await expect(page.getByTestId("telegram-status")).toContainText("Alerts on");
  expect(f.stats.confirmed).toBe(1);
  expect(f.stats.checks).toBe(2);
});

test("disabled providers still permit removal in night mode without offering enrollment", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!, "disabled");
  await signIn(page);
  await pick(page);
  await expect(page.getByTestId("telegram-status")).toContainText("inactive");
  await expect(page.getByRole("button", { name: "Set up Telegram" })).toHaveCount(0);
  await fits(page, page.getByTestId("s26-telegram"));
  await page.getByRole("button", { name: "Remove connection" }).click();
  await page.getByRole("button", { name: "Remove Telegram alerts" }).click();
  await expect(page.getByTestId("telegram-status")).toContainText("No saved connection");
  expect(f.stats.revoked).toBe(1);
  expect(f.stats.starts).toBe(0);
});

for (const [scenario, copy] of [
  ["off", "Telegram alerts are off"], ["unsupported", "wallet that can sign messages"],
  ["custom", "Member sign-in is off for custom servers"],
] as const) {
  test(`${scenario} keeps local defaults and offers no member or messaging action`, async ({ page, baseURL }) => {
    const f = await app(page, baseURL!, scenario);
    await expect(page.getByTestId("s26-telegram")).toContainText(copy);
    await expect(page.getByTestId("telegram-sign-in")).toHaveCount(0);
    await page.getByTestId("s26-event-new").click();
    await expect(page.getByTestId("s26-event-new")).toHaveAttribute("aria-checked", "false");
    expect(f.stats.proofs + f.stats.signed + f.stats.starts + f.stats.checks + f.stats.external).toBe(0);
  });
}

test("network disagreement prevents the wallet opening and preserves an explicit retry", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!, "wrongNetwork");
  await page.getByTestId("telegram-sign-in").click();
  const button = page.getByTestId("member-sign-hold");
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.down("Space");
  try { await expect(page.getByTestId("member-sign-in").getByRole("alert")).toContainText("different network"); }
  finally { await page.keyboard.up("Space"); }
  await expect(button).toBeEnabled();
  await page.getByTestId("member-sign-in").getByRole("button", { name: "Cancel" }).click();
  expect(f.stats.signed + f.stats.proofs + f.stats.starts).toBe(0);
});

test("declining a proof stays on review and never exposes the wallet error", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!, "denied");
  await page.getByTestId("telegram-sign-in").click();
  const sheet = page.getByTestId("member-sign-in");
  const button = page.getByTestId("member-sign-hold");
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.down("Space");
  try { await expect(sheet.getByRole("alert")).toContainText("wallet didn’t sign"); }
  finally { await page.keyboard.up("Space"); }
  await expect(sheet).not.toContainText("Fixture wallet");
  await expect(button).toBeEnabled();
  expect(f.stats.proofs).toBe(0);
});

test("changing accounts while the wallet is open discards a late message signature", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!, "waiting");
  await page.getByTestId("telegram-sign-in").click();
  await hold(page);
  await expect.poll(() => f.stats.signed).toBe(1);
  await page.evaluate(() => window.__changeKey.Phantom!());
  await expect(page.getByTestId("member-sign-in")).toHaveCount(0);
  f.gate.resolve();
  await page.getByTestId("telegram-sign-in").click();
  await expect(page.getByTestId("member-sign-hold")).toBeEnabled();
  await expect(page.getByTestId("member-sign-in")).not.toContainText(f.wallet);
  expect(f.stats.proofs).toBe(0);
});

test("RPC changes in another tab immediately retire a signed-in grant", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!);
  await signIn(page);
  await pick(page);
  await page.evaluate(key => {
    const settings = JSON.parse(localStorage.getItem(key)!);
    settings.rpcPrimary = "https://updated-provider.invalid";
    localStorage.setItem(key, JSON.stringify(settings));
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: JSON.stringify(settings) }));
  }, STORAGE_KEY);
  await expect(page.getByTestId("telegram-status")).toHaveCount(0);
  await expect(page.getByTestId("telegram-sign-in")).toBeVisible();
  expect(f.stats.proofs).toBe(1);
});

test("a brief disconnect with the same adapter key cancels the old wallet prompt", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!, "waiting");
  await page.getByTestId("telegram-sign-in").click();
  await hold(page);
  await expect.poll(() => f.stats.signed).toBe(1);
  await page.evaluate(() => window.__cycleAccount.Phantom!());
  await expect(page.getByTestId("member-sign-in")).toHaveCount(0);
  f.gate.resolve();
  await page.getByTestId("telegram-sign-in").click();
  await expect(page.getByTestId("member-sign-hold")).toBeEnabled();
  expect(f.stats.proofs).toBe(0);
});

test("a short disconnect ends signed-in access even when the account address returns immediately", async ({ page, baseURL }) => {
  const f = await app(page, baseURL!);
  await signIn(page);
  await pick(page);
  await page.evaluate(() => window.__cycleAccount.Phantom!());
  await expect(page.getByTestId("telegram-status")).toHaveCount(0);
  await expect(page.getByTestId("telegram-sign-in")).toBeVisible();
  expect(f.stats.proofs).toBe(1);
});
