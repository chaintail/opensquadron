import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { transferBytes } from "../../import/check/transfer.ts";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { bootFixturePage, walletSignedCount } from "../../../../e2e/support/page.ts";
import payments from "../../import/check/site-payments.json" with { type: "json" };
import { deliver, emit, loadProfile, log } from "./testsupport/profile.ts";

const ms = multisigPda(snapshot.createKey);
const base = `/s/${ms}/apps`;
const requestID = "53e7d844-fb85-4f97-8dbf-fe18610f40c4";
const otherID = "04b4d056-58ac-4638-914d-b0cd2a6abc45";

async function bounds(page: Page) {
  const problems = await page.evaluate(() => {
    const issues: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) issues.push("document");
    for (const element of document.querySelectorAll<HTMLElement>(
      '.os-apps-page, .os-apps-page :is(button,input,code,summary,li,p), .os-apps-review :is(button,a,code,p,h2,summary,li,select)')) {
      const r = element.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      // The editable single-line field may scroll its own value. Its box must stay within the page.
      const clipped = !(element instanceof HTMLInputElement) && element.scrollWidth > element.clientWidth + 1;
      if (r.left < -1 || r.right > innerWidth + 1 || clipped)
        issues.push(element.dataset.testid || element.tagName + " " + element.className);
    }
    return issues;
  });
  expect(problems).toEqual([]);
}

for (const width of [390, 1280]) {
  test(`choose the payment, swap or no-signature path before access · ${width}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 860 });
    await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" });
    const finish = await loadProfile(page, baseURL!, base);
    const review = page.getByTestId("apps-review-site");
    await expect(page.getByTestId("apps")).toContainText("instant signature");
    await page.getByTestId("apps-vault-select").selectOption("1");
    await page.getByTestId("apps-site-lending").click();
    const intent = page.getByTestId("apps-intent");
    const device = page.getByTestId("apps-device");
    const advice = page.getByTestId("apps-advice");
    await expect(intent).toHaveValue("program");
    await expect(advice).toHaveAttribute("data-route", "blocked");
    await expect(page.getByTestId("apps-connect")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();

    const origin = "https://jup.ag.example.test";
    await page.getByTestId("apps-url").fill(origin);
    await page.getByTestId("apps-check-site").click();
    await expect(review).toContainText("Check every character");
    await expect(page.getByTestId("apps-origin")).toHaveText(origin);
    await expect(review.getByRole("heading", { name: origin })).toBeVisible();
    await expect(review).toContainText(vaultPda(ms, 1));
    await expect(review).toContainText("Vault 1");
    await expect(device).toHaveAccessibleName("Device");
    await expect(intent).toHaveAccessibleName("What does the site need?");
    await expect(advice).toContainText("fee payer and only signer");
    await expect(advice).toContainText("Disconnect");
    await expect(page.getByTestId("apps-connect")).toBeVisible();
    await expect(page.getByTestId("apps-use-import")).toHaveAttribute("href", `/s/${ms}/import?vault=1`);
    await expect(page.getByTestId("apps-use-send")).toHaveAttribute("href", `/s/${ms}/send?vault=1`);
    await bounds(page);
    if (width === 1280 && process.env.APPS_SHOTS) await review.locator(".os-sheet__panel").screenshot({
      path: process.env.APPS_SHOTS + "/desktop.png", animations: "disabled",
    });
    for (const [value, explanation] of [
      ["signature", "can’t sign in"], ["personal", "your own account"], ["batch", "one unsigned transaction"],
    ] as const) {
      await intent.selectOption(value);
      await expect(advice).toContainText(explanation);
      await expect(advice).toHaveAttribute("data-route", "blocked");
      for (const id of ["connect", "review-setup", "member-settings", "use-import", "use-swap", "use-send"])
        await expect(page.getByTestId("apps-" + id)).toHaveCount(0);
      await expect(page.getByTestId("apps-check-proposals")).toHaveAttribute("href", `/s/${ms}/proposals`);
      await bounds(page);
    }
    await intent.selectOption("swap");
    await expect(advice).toContainText("fresh check");
    await expect(page.getByTestId("apps-use-import")).toHaveCount(0);
    await expect(page.getByTestId("apps-use-swap")).toHaveAttribute("href", `/s/${ms}/swap?vault=1`);
    await device.selectOption("android");
    await expect(advice).toContainText("Connect vault");
    await expect(advice).toContainText("member account");
    await expect(advice.getByText(/Android Chrome wallet picker/)).toBeInViewport({ ratio: 1 });
    await expect(advice).toContainText("Vault 1");
    await expect(page.getByTestId("apps-connect")).toHaveCount(0);
    await bounds(page);
    if (width === 390 && process.env.APPS_SHOTS) await review.locator(".os-sheet__panel").screenshot({
      path: process.env.APPS_SHOTS + "/android.png", animations: "disabled",
    });
    await device.selectOption("browser");
    await expect(advice).toHaveAttribute("data-route", "manual");
    await expect(page.getByTestId("apps-connect")).toHaveCount(0);
    await intent.selectOption("payment");
    await page.getByTestId("apps-use-import").click();
    await expect(page.getByTestId("s14-vault")).toHaveValue("1");
    await expect(page.getByTestId("s14-text")).toHaveValue("");
    expect(await log(page)).toEqual([]);
    await finish();
  });

  test(`review a single unsigned payment list, decline, then revoke a changed origin · ${width}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 860 });
    const finish = await loadProfile(page, baseURL!, base);
    const grant = { origin: "https://trade.example.test", address: vaultPda(ms, 0) };
    await page.getByTestId("apps-url").fill(grant.origin);
    await page.getByTestId("apps-check-site").click();
    const connect = page.getByTestId("apps-connect");
    await expect(connect).toBeVisible();
    expect(await log(page)).toEqual([]);
    await connect.click();
    const session = page.getByTestId("apps-session");
    await expect(session).toHaveAttribute("data-stage", "permission");
    await expect(session).toContainText(grant.origin);
    await expect(session).toContainText("Compare the site and vault");
    await expect(page.getByTestId("apps-key")).toHaveText(grant.address);
    await expect(page.getByTestId("apps-vault-select")).toHaveCount(0);
    await expect(page.getByTestId("apps-end")).toHaveText("Cancel");
    expect(await log(page)).toEqual([{ kind: "open", ...grant, index: 0 }]);
    await emit(page, { kind: "state", stage: "connected" });
    await expect(session).toHaveAttribute("data-stage", "connected");
    await expect(page.getByTestId("apps-end")).toHaveText("Disconnect");
    const help = page.getByTestId("apps-session-help");
    await help.locator("summary").press("Enter");
    await expect(help).toContainText("check Proposals");
    await bounds(page);
    await deliver(page, payments.v0.transaction, requestID);
    await expect(page.getByTestId("s14-app-origin")).toHaveText(grant.origin);
    await expect(page.getByTestId("s14-app")).toContainText(grant.address);
    await expect(page.getByTestId("s14-totals")).toContainText("4 payments · 3 recipients");
    await expect(page.getByTestId("s14-repeat")).toContainText("Both count");
    await expect(page.getByTestId("s14-create-menu")).toHaveCount(0);
    await page.getByTestId("s14-decline").click();
    await expect(session).toHaveAttribute("data-stage", "connected");
    expect((await log(page)).at(-1)).toEqual({ kind: "result", id: requestID, status: "declined" });
    await deliver(page, payments.legacy.transaction, otherID);
    await expect(page.getByTestId("s14-app-origin")).toBeVisible();
    await emit(page, { kind: "state", stage: "connected", origin: "https://trade.example.test.other.example" });
    await expect(page.getByTestId("s14-app")).toHaveCount(0);
    await expect(page.getByTestId("apps-notice")).toContainText("site or vault changed");
    await expect(page.getByTestId("apps-notice")).toContainText(grant.origin);
    await expect(page.getByTestId("apps-notice")).not.toContainText("other.example");
    expect((await log(page)).at(-1)).toEqual({ kind: "close" });
    expect(await page.evaluate(() => window.__appsProfile.disconnected)).toBe(1);
    await deliver(page, payments.v0.transaction, requestID);
    await expect(page.getByTestId("s14-app")).toHaveCount(0);
    await page.getByTestId("apps-previous-proposals").click();
    await expect(page).toHaveURL(`https://app.opensquadron.com/s/${ms}/proposals`);
    await finish();
  });
}

test("unknown program stops payment review and disconnects before leaving to check Proposals", async ({ page, baseURL }) => {
  const finish = await loadProfile(page, baseURL!, base);
  await page.getByTestId("apps-url").fill("trade.example.test");
  await page.getByTestId("apps-check-site").click();
  await page.getByTestId("apps-connect").click();
  await expect(page.getByTestId("apps-session")).toHaveAttribute("data-stage", "permission");
  await emit(page, { kind: "state", stage: "connected" });
  const vault = vaultPda(ms, 0);
  const wire = transferBytes({
    vault, to: payments.payments[0]!.recipient, lamports: 500n,
    extra: [new TransactionInstruction({ programId: new PublicKey(snapshot.createKey), keys: [], data: Buffer.from([3]) })],
  });
  await deliver(page, Buffer.from(wire).toString("base64"), requestID);
  await expect(page.getByTestId("s14-problem")).toBeVisible();
  await expect(page.locator('[data-testid="s14-create"]:enabled')).toHaveCount(0);
  const help = page.getByTestId("apps-request-help");
  await help.locator("summary").press("Enter");
  await expect(help).toContainText("https://trade.example.test");
  await expect(help).toContainText(vault);
  await expect(help).toContainText("Decline an unsupported request");
  await bounds(page);
  await page.getByTestId("apps-request-check").click();
  await expect(page).toHaveURL(`https://app.opensquadron.com/s/${ms}/proposals`);
  expect((await log(page)).map(event => event.kind)).toEqual(["open", "close"]);
  await finish();
});

test("changing profile, refreshing and revoking never silently reconnect a site", async ({ page, baseURL }) => {
  const finish = await loadProfile(page, baseURL!, base);
  const review = async () => {
    await page.getByTestId("apps-site-swap").click();
    await expect(page.getByTestId("apps-connect")).toBeVisible();
  };
  const session = page.getByTestId("apps-session");
  await review();
  await page.evaluate(() => { window.__appsProfile.enabled = false; });
  await page.getByTestId("apps-connect").click();
  await expect(page.getByTestId("apps-notice")).toContainText("Chrome profile");
  expect(await log(page)).toEqual([]);
  await page.reload();
  await review();
  await page.getByTestId("apps-connect").click();
  await expect(session).toHaveAttribute("data-stage", "permission");
  await page.getByTestId("apps-end").click();
  await expect(session).toHaveCount(0);
  await review();
  await page.getByTestId("apps-connect").click();
  await expect(session).toHaveAttribute("data-stage", "permission");
  await emit(page, { kind: "state", stage: "connected" });
  await expect(session).toHaveAttribute("data-stage", "connected");
  await page.getByTestId("apps-end").click();
  await expect(session).toHaveCount(0);
  await expect(page.getByTestId("apps-notice")).toContainText("Disconnected");
  expect((await log(page)).map(e => e.kind)).toEqual(["open", "close", "open", "close"]);
  await page.getByTestId("apps-vault-select").selectOption("1");
  await expect(page.getByTestId("apps-key")).toHaveText(vaultPda(ms, 1));
  await review();
  await page.getByTestId("apps-connect").click();
  await expect(session).toHaveAttribute("data-stage", "permission");
  expect((await log(page)).at(-1)).toEqual({ kind: "open", index: 1, origin: "https://jup.ag", address: vaultPda(ms, 1) });
  await emit(page, { kind: "state", stage: "connected" });
  await expect(session).toHaveAttribute("data-stage", "connected");
  await page.reload();
  await expect(page.getByTestId("apps-vault")).toBeVisible();
  await expect(session).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("jup.ag");
  expect(await log(page)).toEqual([]);
  await finish();
});

test("missing toolbar consent, interrupted worker and expiry discard access", async ({ page, baseURL }) => {
  await page.clock.install();
  const finish = await loadProfile(page, baseURL!, base);
  const open = async () => {
    await page.getByTestId("apps-site-swap").click();
    await page.getByTestId("apps-connect").click();
    await expect(page.getByTestId("apps-session")).toHaveAttribute("data-stage", "permission");
  };
  await open();
  await deliver(page, payments.v0.transaction, requestID);
  await expect(page.getByTestId("s14-app")).toHaveCount(0);
  await expect(page.getByTestId("apps-notice")).toContainText("unexpectedly");
  await open();
  await emit(page, { kind: "state", stage: "connected", address: vaultPda(ms, 1) });
  await expect(page.getByTestId("apps-notice")).toContainText("site or vault changed");
  await expect(page.getByTestId("apps-key")).toHaveText(vaultPda(ms, 0));
  await expect(page.getByTestId("apps-session")).toHaveCount(0);
  await open();
  await emit(page, { kind: "state", stage: "connected" });
  await page.evaluate(() => window.__appsProfile.expire());
  await expect(page.getByTestId("apps-notice")).toContainText("companion disconnected");
  await page.reload();
  await page.evaluate(() => { window.__appsProfile.lease = 15_000; });
  await open();
  await emit(page, { kind: "state", stage: "connected" });
  await deliver(page, payments.v0.transaction, otherID);
  await expect(page.getByTestId("s14-app-origin")).toBeVisible();
  await page.clock.fastForward(15_010);
  await expect(page.getByTestId("apps-notice")).toContainText("expired");
  await expect(page.getByTestId("s14-app")).toHaveCount(0);
  await finish();
});

test("Android defaults to member and vault guidance even when a companion answers", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: "Android Seeker Chrome/129" }));
  const finish = await loadProfile(page, baseURL!, base);
  await page.getByTestId("apps-site-swap").click();
  const advice = page.getByTestId("apps-advice");
  await expect(advice).toHaveAttribute("data-route", "android");
  await expect(advice).toContainText("member account");
  await expect(advice).toContainText("Connect vault");
  await expect(page.getByTestId("apps-connect")).toHaveCount(0);
  await page.getByTestId("apps-intent").selectOption("signature");
  await expect(advice).toHaveAttribute("data-route", "blocked");
  await expect(advice).not.toContainText("Connect vault");
  await page.keyboard.press("Escape");
  expect(await log(page)).toEqual([]);
  await finish();
});

test("a watch identity can inspect the domain and manual route without site access", async ({ page, baseURL }) => {
  const finish = await loadProfile(page, baseURL!, base, "watch");
  await page.getByTestId("apps-site-swap").click();
  await expect(page.getByTestId("apps-member-settings")).toHaveText("Connect a wallet");
  await expect(page.getByTestId("apps-connect")).toHaveCount(0);
  await page.getByTestId("apps-intent").selectOption("personal");
  await expect(page.getByTestId("apps-member-settings")).toHaveCount(0);
  await expect(page.getByTestId("apps-advice")).toContainText("personal wallet");
  await page.keyboard.press("Escape");
  expect(await log(page)).toEqual([]);
  await finish();
});

test("disconnecting the member discards the active site and pending request", async ({ page, baseURL }) => {
  const finish = await loadProfile(page, baseURL!, base);
  await page.getByTestId("apps-site-swap").click();
  await page.getByTestId("apps-connect").click();
  await expect(page.getByTestId("apps-session")).toHaveAttribute("data-stage", "permission");
  await emit(page, { kind: "state", stage: "connected" });
  await deliver(page, payments.v0.transaction, requestID);
  await expect(page.getByTestId("s14-app-origin")).toHaveText("https://jup.ag");
  await page.getByTestId("identity-button").click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(page.getByTestId("s14-app")).toHaveCount(0);
  await expect(page.getByTestId("apps-session")).toHaveCount(0);
  expect(await page.evaluate(() => window.__appsProfile.disconnected)).toBe(1);
  expect((await log(page)).map(e => e.kind)).toEqual(["open", "close"]);
  await finish();
});

for (const width of [320, 390, 768, 1280]) for (const scheme of ["light", "dark"] as const) {
  test(`directory, custom site and review at ${width} in ${scheme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 820 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const h = await bootFixturePage(page, { identity: scheme === "light" ? "wallet" : "watch" });
    const leaks: string[] = [];
    page.on("request", r => { if (!r.url().startsWith("http://localhost:") && r.resourceType() !== "websocket") leaks.push(new URL(r.url()).hostname); });
    await page.goto(base);
    await expect(page.getByTestId("apps-key")).toHaveText(vaultPda(ms, 0), { timeout: 20_000 });
    await bounds(page);
    await page.getByTestId("apps-vault-select").selectOption("1");
    await expect(page.getByTestId("apps-key")).toHaveText(vaultPda(ms, 1));
    await expect(page.getByTestId("apps-import")).toHaveAttribute("href", `/s/${ms}/import?vault=1`);
    await page.getByTestId("apps-site-swap").focus();
    await page.keyboard.press("Enter");
    const review = page.getByTestId("apps-review-site");
    await expect(review).toBeVisible();
    await expect(page.getByTestId("apps-origin")).toHaveText("https://jup.ag");
    await expect(review).toContainText(vaultPda(ms, 1));
    await expect(review).toContainText("stays disconnected");
    await expect(page.getByTestId("apps-connect")).toHaveCount(0);
    await expect(page.getByTestId("apps-open-site")).toHaveAttribute("rel", "noopener noreferrer");
    const setup = review.getByTestId("apps-review-setup");
    const toggle = setup.locator("summary");
    await expect(setup).not.toHaveAttribute("open");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(setup).toHaveAttribute("open");
    await expect(setup).toContainText("Load unpacked");
    await expect(setup).toContainText("same Chrome profile");
    await expect(setup).toContainText("ID alone can’t verify a build");
    await expect(setup).toContainText("Open with companion");
    await expect(setup).toContainText("app.opensquadron.com");
    await expect(setup.locator("a,button")).toHaveCount(0);
    await bounds(page);
    await page.keyboard.press("Space");
    await expect(setup).not.toHaveAttribute("open");
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();
    await expect(page.getByTestId("apps-site-swap")).toBeFocused();
    const input = page.getByTestId("apps-url");
    await input.fill("https://example.test/login?user=test");
    await input.press("Enter");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(review).toBeHidden();
    await expect(page.getByTestId("apps-origin")).toHaveCount(0);
    await bounds(page);
    const custom = "a".repeat(57) + ".example.test";
    await input.fill(custom);
    await page.getByTestId("apps-check-site").click();
    await expect(review).toContainText("Check every character");
    await expect(page.getByTestId("apps-origin")).toHaveText("https://" + custom);
    await expect(page.getByTestId("apps-open-site")).toHaveAttribute("href", "https://" + custom + "/");
    await bounds(page);
    await review.getByRole("button", { name: "Cancel" }).click();
    const directoryHelp = page.getByTestId("apps-setup");
    await directoryHelp.locator("summary").click();
    await expect(directoryHelp).toContainText("reload it and refresh Apps");
    await expect(directoryHelp.locator("code")).toHaveText("bchnjafljcaeaampbhabfhmgknfhflmp");
    await page.getByTestId("apps-guide").locator("summary").click();
    await expect(page.getByTestId("apps-guide")).toContainText("several SOL or checked token payments");
    await expect(page.getByTestId("apps-guide")).toContainText("Each payment counts");
    await expect(page.getByTestId("apps-guide")).toContainText("Requests for multiple transactions, login signatures");
    await expect(page.getByTestId("apps-guide")).toContainText("checked token transfer");
    await expect(page.getByTestId("apps-guide")).toContainText("Voting and execution happen separately");
    await bounds(page);
    expect(leaks).toEqual([]);
    expect(await walletSignedCount(page)).toBe(0);
    h.assertClean();
  });
}

test("missing clipboard permission selects the correct address and Import keeps that vault", async ({ page }) => {
  const h = await bootFixturePage(page, { identity: "watch" });
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto(base);
  await page.getByTestId("apps-vault-select").selectOption("1");
  await page.getByTestId("apps-copy").click();
  await expect(page.getByTestId("apps-vault")).toContainText("Copy the selected address");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(vaultPda(ms, 1));
  await page.getByTestId("apps-import").click();
  await expect(page.getByTestId("s14-vault")).toHaveValue("1");
  h.assertClean();
});

test("the site opens only on an explicit visit, with no address, opener or referrer", async ({ page }) => {
  const h = await bootFixturePage(page);
  await page.context().route("https://jup.ag/**", r => r.fulfill({ contentType: "text/html", body: "<title>Local site</title>" }));
  await page.goto(base);
  await page.getByTestId("apps-site-swap").click();
  expect(page.context().pages()).toHaveLength(1);
  const tab = page.context().waitForEvent("page");
  await page.getByTestId("apps-open-site").click();
  const site = await tab;
  await site.waitForLoadState();
  expect(await site.evaluate(() => [location.href, window.opener, document.referrer])).toEqual(["https://jup.ag/", null, ""]);
  expect(await walletSignedCount(page)).toBe(0);
  h.assertClean();
});

test("never advertise or copy a vault address that fails derivation", async ({ page }) => {
  const h = await bootFixturePage(page);
  await page.goto(`/s/${snapshot.multisig}/apps`);
  await expect(page.getByTestId("apps-vault-error")).toContainText("couldn’t verify");
  for (const id of ["key", "copy", "import", "url", "connect"]) await expect(page.getByTestId("apps-" + id)).toHaveCount(0);
  h.assertClean();
});
