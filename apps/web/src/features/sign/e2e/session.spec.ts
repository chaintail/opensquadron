import { test, expect, type Page } from "@playwright/test";
import { Keypair } from "@solana/web3.js";
import { attachTestEd25519Wallet } from "./wallet.ts";

type Probe = {
  __testWallet: { prompts: number; signed: number; pause: boolean; cycle(): void };
  __chainProbe: { sends: number; checks: number; pauseStatus: boolean };
};

const counts = (page: Page) => page.evaluate(() => {
  const { __testWallet: wallet, __chainProbe: chain } = window as unknown as Probe;
  return [wallet.prompts, wallet.signed, chain.sends];
});
async function cycle(page: Page) {
  await page.evaluate(() => (window as unknown as Probe).__testWallet.cycle());
}

async function start(page: Page) {
  await page.context().route("**/*", r => new URL(r.request().url()).hostname === "127.0.0.1" ? r.continue() : r.abort());
  const key = Keypair.generate();
  await page.addInitScript(signer => {
    Object.assign(window, { __opensquadronLocalChain: { market: "pass", signer } });
  }, key.publicKey.toBase58());
  await attachTestEd25519Wallet(page, key, { name: "Test wallet", delayMs: 0 });
  const path = "/s/HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a/proposals/6/sign";
  await page.goto("/src/features/sign/e2e/harness.html?probeSession=1&at=" + encodeURIComponent(path));
  await page.getByTestId("sign-approve").press("Enter", { timeout: 20_000 });
  const hold = page.getByTestId("s11-hold");
  await expect(hold).toBeEnabled({ timeout: 15_000 });
  await hold.scrollIntoViewIfNeeded();
  return hold;
}

async function press(page: Page) {
  const hold = page.getByTestId("s11-hold");
  await expect(hold).toBeEnabled({ timeout: 15_000 });
  await hold.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await hold.boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
}

async function approve(page: Page) {
  await press(page);
  await page.getByTestId("s11-hold").waitFor({ state: "detached", timeout: 8_000 });
  await page.mouse.up();
}

async function reopen(page: Page) {
  await expect(page.getByTestId("s11-session-ended")).toBeVisible();
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await expect(page.getByTestId("s11-session-close")).toBeFocused();
  await page.getByTestId("s11-session-close").press("Enter");
  await expect(page.getByTestId("s11")).not.toBeVisible();
  await page.getByTestId("sign-approve").press("Enter");
  await approve(page);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
}

for (const interrupted of [false, true]) test("active sign review submits once and checks " + (interrupted ? "across a session change" : "with the original signer"), async ({ page }) => {
  await start(page);
  await page.evaluate(() => { (window as unknown as Probe).__chainProbe.pauseStatus = true; });
  await approve(page);
  await expect.poll(async () => (await counts(page))[2], { timeout: 12_000 }).toBe(1);
  if (interrupted) await cycle(page);
  await page.evaluate(() => {
    (window as unknown as Probe).__chainProbe.pauseStatus = false;
    window.dispatchEvent(new Event("release-status"));
  });
  const result = page.getByTestId("s11-result");
  await expect(result).toContainText(/Approved|Check proposal/, { timeout: 15_000 });
  if ((await result.innerText()).includes("Check proposal")) {
    await expect(page.getByTestId("s11-signature")).toBeVisible();
    await page.getByTestId("s11-check-status").press("Enter");
  }
  await expect(result).toContainText("Approved", { timeout: 15_000 });
  expect(await counts(page)).toEqual([1, 1, 1]);
});

for (const timing of ["before", "during"] as const) {
  test("a same-tick account cycle " + timing + " a hold retires the old action until a fresh review", async ({ page }) => {
    const button = await start(page);
    const original = (await button.elementHandle())!;
    if (timing === "during") await press(page);
    await cycle(page);
    await expect.poll(() => original.evaluate(node => node.isConnected)).toBe(false);
    if (timing === "during") await page.mouse.up();
    await page.locator('[data-testid="s11-session-ended"], [data-testid="s11-hold"]:enabled').first().waitFor();
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual([0, 0, 0]);
    await reopen(page);
    expect(await counts(page)).toEqual([1, 1, 1]);
  });
}

test("a late approval returned after an account cycle cannot be submitted", async ({ page }) => {
  await start(page);
  await page.evaluate(() => { (window as unknown as Probe).__testWallet.pause = true; });
  await approve(page);
  await expect.poll(async () => (await counts(page))[0], { timeout: 12_000 }).toBe(1);
  await cycle(page);
  await page.evaluate(() => {
    (window as unknown as Probe).__testWallet.pause = false;
    window.dispatchEvent(new Event("release-wallet"));
  });
  await expect.poll(() => counts(page)).toEqual([1, 1, 0]);
  await reopen(page);
  expect(await counts(page)).toEqual([2, 2, 1]);
});
