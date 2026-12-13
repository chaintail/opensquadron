/**
 * S11 acceptance on the development build: an injected Ed25519 wallet (ephemeral Controller key),
 * the local chain and the fixture squadron. Walks approve, the time lock countdown, execute and
 * the three keeper settlement outcomes; verifies endpoint disagreement, unknown-instruction hard
 * refusal (AND-01), sign-and-send-only wallet and bogus-signature refusal (AND-02), and known
 * danger-flag acknowledgement. Set SHOTS to opt into captures.
 */
import { packedPayment, token2022 } from "../../import/check/packed.ts";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { Keypair } from "@solana/web3.js";
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import { attachTestEd25519Wallet } from "./wallet.ts";

const RECORDED = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const SHOTS = process.env.SHOTS ?? "/tmp/claude-1000/opensquadron-shots/WEB-07";


type Scenario = {
  market?: "pass" | "stop" | "missing";
  mismatch?: boolean;
  executeFails?: boolean;
  settlement?: "filled" | "refunded" | "failed";
  down?: boolean;
  stale?: boolean;
  changed?: boolean;
  signer?: string;
};

async function boot(
  page: Page,
  scenario: Scenario = {},
  wallet: "wallet" | "signAndSendOnly" | "watch" | "none" = "wallet",
  time?: number,
  delayMs?: number,
) {
  await page.context().route("**/*", (r) => (new URL(r.request().url()).hostname === "127.0.0.1" ? r.continue() : r.abort()));
  await page.clock.install({ time });
  const kp = wallet === "wallet" || wallet === "signAndSendOnly" ? Keypair.generate() : null;
  const fullScenario: Scenario = kp ? { ...scenario, signer: kp.publicKey.toBase58() } : scenario;
  await page.addInitScript((s) => {
    (globalThis as { __opensquadronLocalChain?: unknown }).__opensquadronLocalChain = s;
  }, { market: "pass" as const, ...fullScenario });
  if (kp) {
    await attachTestEd25519Wallet(page, kp, {
      name: "Test wallet",
      signTransaction: wallet === "wallet",
      ...(delayMs === undefined ? {} : { delayMs }),
    });
  }
  if (wallet === "watch") await page.addInitScript((k) => window.localStorage.setItem("opensquadron.watch.v1", k), CONTROLLER);
}

async function visit(page: Page, path: string) {
  await page.goto("/src/features/sign/e2e/harness.html?at=" + encodeURIComponent(path));
}

async function shot(page: Page, info: TestInfo, name: string) {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${info.project.name === "phone" ? 390 : 1280}-${name}.png` });
}

async function steer(page: Page, scenario: Scenario) {
  await page.evaluate((s) => {
    const g = globalThis as { __opensquadronLocalChain?: Scenario };
    const prev = g.__opensquadronLocalChain;
    g.__opensquadronLocalChain = prev?.signer ? { signer: prev.signer, market: prev.market, ...s } : s;
  }, scenario);
}

async function hold(page: Page) {
  const button = page.getByTestId("s11-hold");
  await expect(button).toBeEnabled({ timeout: 15_000 });
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // Held until the fill completes and the sheet moves on.
  await button.waitFor({ state: "detached", timeout: 6000 });
  await page.mouse.up();
}

async function signed(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __testWallet?: { signed: number } }).__testWallet?.signed ?? 0);
}

async function approveThenExecute(page: Page, info: TestInfo, tag: string) {
  await visit(page, `/s/${RECORDED}/proposals/6/sign`);
  await expect(page.getByTestId("sign-strip")).toBeVisible({ timeout: 30_000 });
  // Time lock is 600 s, so the plain approve is offered, never approve-and-execute.
  await expect(page.getByTestId("sign-approve-execute")).toHaveCount(0);
  await page.getByTestId("sign-approve").click();
  await expect(page.getByTestId("s11")).toBeVisible();
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 15_000 });
  if (tag === "filled") await shot(page, info, "s11-approve-ready");
  await hold(page);
  await expect(page.getByTestId("s11-wallet")).toBeVisible();
  if (tag === "filled") await shot(page, info, "s11-wallet");
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  await expect(page.getByTestId("s11-countdown")).toContainText(/Unlocks\sin\s(10:00|9:5\d)/);
  await expect(page.getByTestId("s11-formation")).toContainText(/2\sof\s2/);
  if (tag === "filled") await shot(page, info, "s11-approved-countdown");
  await page.getByTestId("s11-done").click();
  await expect(page.getByTestId("s11")).toBeHidden();
  await expect(page.getByTestId("sign-dock-countdown")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("sign-execute")).toHaveCount(0);

  // The countdown runs out on the device clock and on the chain's.
  await page.clock.fastForward("10:02");
  await expect(page.getByTestId("sign-execute")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("sign-execute").click();
  await expect(page.getByTestId("s11-exec-check")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to execute");
  if (tag === "filled") await shot(page, info, "s11-execute-ready");
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Executed", { timeout: 15_000 });
  await expect(page.getByTestId("s11-step-request")).toHaveAttribute("data-state", "done");
  await expect(page.getByTestId("s11-step-keeper")).toHaveAttribute("data-state", "now", { timeout: 10_000 });
  await expect(page.getByTestId("s11-step-fill")).toContainText("Outcome pending");
  await expect(page.getByTestId("s11-step-fill")).not.toContainText("Filled");
  await expect(page.getByTestId("s11-step-keeper")).toContainText(/expires\sin\s0:\d\d/);
  if (tag === "filled") await shot(page, info, "s11-settlement-pending");
  expect(await signed(page)).toBe(2);
}

test("approve, countdown, execute, filled", async ({ page }, info) => {
  await boot(page, { settlement: "filled" });
  await approveThenExecute(page, info, "filled");
  await page.clock.fastForward("00:08");
  await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "done", { timeout: 15_000 });
  await expect(page.getByTestId("s11-step-fill")).toContainText("Filled");
  await expect(page.getByTestId("s11-step-keeper")).toHaveAttribute("data-state", "done");
  await shot(page, info, "s11-settlement-filled");
});

test("execute, refunded", async ({ page }, info) => {
  await boot(page, { settlement: "refunded" });
  await approveThenExecute(page, info, "refunded");
  await page.clock.fastForward("00:08");
  await expect(page.getByTestId("s11-step-fill")).toContainText("Refund pending", { timeout: 15_000 });
  await page.clock.fastForward("00:08");
  await expect(page.getByTestId("s11-step-fill")).toContainText("Refunded", { timeout: 15_000 });
  await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "done");
  await shot(page, info, "s11-settlement-refunded");
});

test("execute, failed", async ({ page }, info) => {
  await boot(page, { settlement: "failed" });
  await approveThenExecute(page, info, "failed");
  await page.clock.fastForward("00:08");
  await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "stop", { timeout: 15_000 });
  await expect(page.getByTestId("s11-step-fill")).toContainText("Failed");
  await shot(page, info, "s11-settlement-failed");
});

test("endpoint reads that disagree keep the hold locked", async ({ page }, info) => {
  await boot(page, { mismatch: true });
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await shot(page, info, "s11-endpoints-disagree");
  // Endpoints that agree again unlock it only after a fresh read.
  await steer(page, {});
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  expect(await signed(page)).toBe(0);
});

test("a disagreement found while the hold is offered locks it", async ({ page }) => {
  await boot(page, {});
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 30_000 });
  await steer(page, { mismatch: true });
  // Past the re-check age, the hold reads both endpoints again before the wallet opens.
  await page.clock.fastForward("00:25");
  await hold(page);
  await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 15_000 });
  await expect(page.getByTestId("s11-wallet")).toHaveCount(0);
  expect(await signed(page)).toBe(0);
});

test("a failed execute simulation blocks execute", async ({ page }, info) => {
  await boot(page, { executeFails: true });
  await visit(page, `/s/${RECORDED}/proposals/6/sign`);
  await page.getByTestId("sign-approve").click({ timeout: 30_000 });
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  await page.getByTestId("s11-done").click();
  await page.clock.fastForward("10:02");
  await page.getByTestId("sign-execute").click({ timeout: 15_000 });
  await expect(page.getByTestId("s11-blocked")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await shot(page, info, "s11-execute-check-failed");
});

test("reject, the wallet closing, and try again", async ({ page }, info) => {
  await boot(page, {});
  await visit(page, `/s/${RECORDED}/proposals/6/sign`);
  await page.getByTestId("sign-reject").click({ timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to reject", { timeout: 15_000 });
  await shot(page, info, "s11-reject-ready");
  await page.evaluate(() => {
    (window as unknown as { __testWallet: { reject: boolean } }).__testWallet.reject = true;
  });
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Not sent", { timeout: 15_000 });
  await expect(page.getByTestId("s11-error-line")).toHaveText("The wallet closed before signing.");
  await shot(page, info, "s11-not-sent");
  await page.evaluate(() => {
    (window as unknown as { __testWallet: { reject: boolean } }).__testWallet.reject = false;
  });
  await page.getByTestId("s11-retry").click();
  await hold(page);
  await expect(page.getByTestId("s11-rejection")).toContainText("1 of 2 votes to reject", { timeout: 15_000 });
  await expect(page.getByTestId("s11-result")).toContainText("Voted to reject");
  await expect(page.getByTestId("s11-formation")).toHaveCount(0);
});

test("states: checking, empty, error, stale, watch only", async ({ page }, info) => {
  await boot(page, { stale: true });
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11")).toBeVisible({ timeout: 30_000 });
  if (process.env.SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name === "phone" ? 390 : 1280}-s11-checking.png` });
  await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 15_000 });
  await expect(page.getByTestId("s11")).toContainText("Stale");
  await expect(page.getByTestId("s11-earlier")).toHaveText("Earlier simulation");
  await shot(page, info, "s11-stale");

  await visit(page, `/s/${RECORDED}/proposals/99/sign`);
  await expect(page.getByTestId("sign-empty")).toBeVisible({ timeout: 30_000 });
  await shot(page, info, "sign-empty");
});

test("states: error with retry", async ({ page }, info) => {
  await boot(page, { down: true });
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("sign-error")).toBeVisible({ timeout: 30_000 });
  await shot(page, info, "sign-error");
  await steer(page, {});
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 15_000 });
});

test("states: watch only", async ({ page }, info) => {
  await boot(page, {}, "watch");
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-blocked")).toContainText("Connect a wallet to vote", { timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await shot(page, info, "s11-watch-only");
});

test("the direct approve route checks current prices and a new Stop requires acknowledgement", async ({ page }) => {
  await boot(page, { market: "stop" });
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-price")).toContainText("outside your 0.50% price tolerance", { timeout: 15_000 });
  await expect(page.getByTestId("s11-hold")).toBeDisabled();
  await page.getByTestId("s11-ack").check();
  await expect(page.getByTestId("s11-hold")).toBeEnabled();
  expect(await signed(page)).toBe(0);
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  expect(await signed(page)).toBe(1);
});

test("a price moving beyond tolerance while holding stops the wallet handoff", async ({ page }) => {
  await boot(page);
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  const button = page.getByTestId("s11-hold");
  await expect(button).toBeEnabled({ timeout: 15_000 });
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await steer(page, { market: "stop" });
  await expect(page.getByTestId("s11-price-changed")).toBeVisible({ timeout: 15_000 });
  await page.mouse.up();
  await expect(page.getByTestId("s11-ack")).not.toBeChecked();
  await expect(button).toBeDisabled();
  expect(await signed(page)).toBe(0);
});

test("a price refresh paused offline cannot open the wallet on reconnect", async ({ page }) => {
  await boot(page);
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  const button = page.getByTestId("s11-hold");
  await expect(button).toBeEnabled({ timeout: 15_000 });
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(page.getByTestId("s11-price")).toContainText("Checking prices again");
  await page.mouse.up();
  await page.clock.fastForward(16_000);
  await expect(page.getByTestId("s11-price-changed")).toContainText("Check your connection");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(button).toBeEnabled();
  expect(await signed(page)).toBe(0);
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  expect(await signed(page)).toBe(1);
});

test("missing market prices remain explicit and cannot use an unchecked hold", async ({ page }) => {
  await boot(page, { market: "missing" });
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-price")).toContainText("could not be verified", { timeout: 15_000 });
  await expect(page.getByTestId("s11-hold")).toBeDisabled();
  expect(await signed(page)).toBe(0);
});

test("a known danger flag holds the approve behind the acknowledgement", async ({ page }, info) => {
  await boot(page, { changed: true });
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-flag-AUTHORITY_CHANGE")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toContainText("anyway");
  await expect(page.getByTestId("s11-hold")).toBeDisabled();
  await shot(page, info, "s11-acknowledge");
  await page.getByTestId("s11-ack").check();
  await expect(page.getByTestId("s11-hold")).toBeEnabled();
});

test("an unknown instruction hard-blocks approve with every action and warning visible, while reject stays open (AND-01, QA-03a BLOCKER-4a)", async ({ page }, info) => {
  await boot(page, {});
  await visit(page, `/s/${RECORDED}/proposals/7/sign/approve`);
  await expect(page.getByTestId("s11-blocked")).toContainText("Unknown instruction. Cannot approve or execute.", { timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await expect(page.getByTestId("s11-ack")).toHaveCount(0);
  // The sheet names the block, not the verb it cannot sign, and no line advises approving.
  await expect(page.getByTestId("s11").locator(".os-sheet__title")).toContainText("Cannot approve");
  await expect(page.getByTestId("s11")).not.toContainText("Do not approve unless you know what it does.");
  await expect(page.getByTestId("s11-blocked")).toContainText("You can still reject or cancel it.");
  await expect(page.getByTestId("s11")).toContainText("and 1 more action");
  await expect(page.getByTestId("s11-actions").locator(".sg-act")).toHaveCount(2);
  await expect(page.getByTestId("s11-flag-VAULT_TAKEOVER")).toContainText("Vault ownership changes");
  await expect(page.getByTestId("s11-flag-UNKNOWN_PROGRAM")).toContainText("Unknown program");
  await expect(page.getByTestId("s11-flag-contradicted")).toBeVisible();
  expect(await signed(page)).toBe(0);
  await page.getByTestId("s11-blocked").scrollIntoViewIfNeeded();
  await shot(page, info, "s11-warnings");

  // Reject stays available for an unknown-instruction proposal.
  await visit(page, `/s/${RECORDED}/proposals/7/sign/reject`);
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to reject", { timeout: 15_000 });
  await hold(page);
  await expect(page.getByTestId("s11-rejection")).toContainText("The rejection threshold was reached.", { timeout: 15_000 });
  await expect(page.getByTestId("s11-result")).toContainText("Rejected");
  await expect(page.getByTestId("s11-formation")).toHaveCount(0);
  expect(await signed(page)).toBe(1);
});

test("a sign-and-send-only wallet is refused for approve with no hold offered (AND-02)", async ({ page }) => {
  await boot(page, {}, "signAndSendOnly");
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-blocked")).toContainText("Wallet cannot sign without sending.", { timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
});

test("a bogus wallet signature is rejected before send (AND-02)", async ({ page }) => {
  await boot(page, {});
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 30_000 });
  await page.evaluate(() => {
    (window as unknown as { __testWallet: { bogus: boolean } }).__testWallet.bogus = true;
  });
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Not sent", { timeout: 15_000 });
});

test("a proposal that changed before the wallet is shown again and the wallet stays closed (QA-03a HIGH-3)", async ({ page }, info) => {
  await boot(page, {});
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  const button = page.getByTestId("s11-hold");
  await expect(button).toBeEnabled({ timeout: 30_000 });
  await expect(page.getByTestId("s11-ack")).toHaveCount(0);
  await steer(page, { changed: true });
  // Past the re-check age, the hold reads both endpoints again before the wallet opens.
  await page.clock.fastForward("00:25");
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(page.getByTestId("s11-changed")).toBeVisible({ timeout: 15_000 });
  await page.mouse.up();
  await expect(page.getByTestId("s11-wallet")).toHaveCount(0);
  expect(await signed(page)).toBe(0);
  await expect(page.getByTestId("s11-flag-AUTHORITY_CHANGE")).toBeVisible();
  await expect(page.getByTestId("s11-ack")).not.toBeChecked();
  await expect(page.getByTestId("s11-hold")).toBeDisabled();
  await shot(page, info, "s11-changed");
});

test("an instruction no decoder words shows raw above the unknown-instruction block (AND-01, fix review R4)", async ({ page }, info) => {
  await boot(page, {});
  await visit(page, `/s/${RECORDED}/proposals/7/sign/approve`);
  await expect(page.getByTestId("s11-blocked")).toContainText("Unknown instruction. Cannot approve or execute.", { timeout: 30_000 });
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await expect(page.getByTestId("s11-ack")).toHaveCount(0);
  const raw = page.getByTestId("s11-action-1").getByTestId("s11-raw");
  await expect(raw).toContainText("8DgwLzqG2AXmPMnJsy6y6CiDmcDvAcGS38j6KLxD2MnK");
  await expect(raw.getByTestId("s11-raw-account-0")).toContainText("B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL");
  await expect(raw.getByTestId("s11-raw-account-0")).toContainText("signer");
  await expect(raw.getByTestId("s11-raw-account-0")).toContainText("writable");
  await expect(raw.getByTestId("s11-raw-account-1")).toContainText("2hd2M1MftPuSgKmZRgogyrhkqtzkuVrsQuMry4KRk7zw");
  await expect(raw.getByTestId("s11-raw-account-1")).toContainText("writable");
  await expect(raw.getByTestId("s11-raw-account-1")).not.toContainText("signer");
  await expect(raw.getByTestId("s11-raw-data")).toHaveText("e445a52e51cb9a1d40420f0000000000");
  // A worded action has no raw block, and the raw block stays inside the sheet at every width.
  await expect(page.getByTestId("s11-action-0").getByTestId("s11-raw")).toHaveCount(0);
  const sheet = (await page.getByTestId("s11").boundingBox())!;
  const box = (await raw.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(sheet.x);
  expect(box.x + box.width).toBeLessThanOrEqual(sheet.x + sheet.width + 0.5);
  await raw.scrollIntoViewIfNeeded();
  await shot(page, info, "s11-raw");
});

for (const change of ["", "balance", "network", "policy"] as const) test(`stored Jupiter swap ${change ? "refuses a changed or missing " + change : "submits one vote for the verified minimum"}`, async ({ page }) => {
  await boot(page);
  await page.addInitScript(serverUrl => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
    version: 1, network: "mainnet-beta", serverUrl, rpcPrimary: "https://test-vault-a.invalid", rpcSecondary: "https://test-vault-b.invalid",
  })), change === "policy" ? "https://no-policy.invalid" : "");
  await page.route("**/features/sign/devStack.ts*", route => route.fulfill({
    contentType: "application/javascript",
    body: 'export { createLocalStack } from "/src/features/sign/e2e/swapStack.ts";',
  }));
  await visit(page, `/s/${RECORDED}/proposals/1/sign/approve`);
  if (change === "policy") {
    await expect(page.getByTestId("s11-price")).toContainText("policy could not be verified", { timeout: 20_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    await expect(page.getByTestId("s11-recheck")).toBeVisible();
    expect(await signed(page)).toBe(0);
    return;
  }
  await expect(page.getByTestId("s11-price")).toContainText("No server connected", { timeout: 20_000 });
  await expect(page.getByTestId("s11")).toContainText("0.03456384");
  await expect(page.getByTestId("s11-hold")).toBeDisabled();
  await page.getByTestId("s11-ack").check();
  await hold(page);
  await expect(page.getByTestId("s11-wallet")).toBeVisible();
  type Browser = { storedCheck: { sent: string[]; state: { moved: boolean } } };
  if (change === "balance") await page.evaluate(() => { (window as unknown as Browser).storedCheck.state.moved = true; });
  if (change === "network") await page.evaluate(() => {
    const previous = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).includes("test-vault-b.invalid")) return previous(url, init);
      const rpc = JSON.parse(String(init?.body));
      return Response.json({ id: rpc.id, jsonrpc: "2.0", result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1" });
    };
  });
  // The stored bank confirms the signature, keeping its recorded active account.
  // Only the vote is known. Don’t invent an approval or repeat the old tally.
  await expect(page.getByTestId("s11-result")).toContainText(change ? "Not sent" : "Voted to approve", { timeout: 15_000 });
  if (!change) {
    await expect(page.getByTestId("s11-refreshing")).toBeVisible();
    await expect(page.getByTestId("s11-formation")).toHaveCount(0);
  }
  expect(await signed(page)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as Browser).storedCheck.sent.length)).toBe(change ? 0 : 1);
});

test("direct cancellation during the lock reports a partial vote and prevents another ballot", async ({ page }) => {
  // The clock must start inside #5’s original ten-minute time lock.
  await boot(page, {}, "wallet", FIXTURE_OBSERVED_AT);
  await visit(page, `/s/${RECORDED}/proposals/5/sign/cancel`);
  await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 30_000 });
  await expect(page.getByTestId("s11")).toContainText("1 of 2 votes to cancel");
  await expect(page.getByTestId("s11")).toContainText("Scheduled unlock");
  await expect(page.getByTestId("s11")).toContainText("A partial vote doesn’t pause execution.");
  await expect(page.getByTestId("s11")).toContainText("Your wallet signs one vote to cancel.");
  expect(await page.getByTestId("s11").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect((await page.getByTestId("s11-hold").boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await hold(page);
  await expect(page.getByTestId("s11-result")).toContainText("Voted to cancel", { timeout: 15_000 });
  await expect(page.getByTestId("s11-cancellation")).toContainText("1 of 2 votes to cancel");
  expect(await signed(page)).toBe(1);
  await page.getByTestId("s11-done").click();
  await expect(page.getByTestId("sign-dock")).toContainText("You voted to cancel.");
  await expect(page.getByTestId("sign-cancel")).toHaveCount(0);
  await expect(page.getByTestId("sign-dock-countdown")).toBeVisible();
  await expect(page.getByTestId("sign-execute")).toHaveCount(0);
  await page.clock.fastForward("06:01");
  // The original #5 read still has a locked result. Elapsed local time alone
  // offers a fresh review, never an execution or an automatic wallet request.
  await expect(page.getByTestId("sign-strip")).toContainText("Check unlock");
  await expect(page.getByTestId("sign-strip")).not.toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("sign-execute")).toHaveCount(0);
  await expect(page.getByTestId("sign-cancel")).toHaveCount(0);
  await page.getByTestId("sign-recheck-execution").click();
  await expect(page.getByTestId("s11")).toBeVisible();
  expect(await signed(page)).toBe(1);
});

for (const mode of ["existing", "create", "changed", "fee"] as const) test("stored Token-2022 approval " + mode, async ({ page, isMobile }) => {
  await boot(page, {}, "wallet", undefined, mode === "changed" ? 1500 : 200);
  if (isMobile && mode === "create") await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: mode === "create" ? "light" : "dark", reducedMotion: "reduce" });
  await page.addInitScript(value => { Object.assign(window, { storedToken: value }); }, mode);
  await page.route("**/features/sign/devStack.ts*", route => route.fulfill({
    contentType: "application/javascript",
    body: 'export { createLocalStack } from "/src/features/sign/e2e/swapStack.ts";',
  }));
  await visit(page, `/s/${RECORDED}/proposals/1/sign/approve`);
  const sheet = page.getByTestId("s11");
  if (mode === "fee") {
    await expect(sheet).toContainText("only ImmutableOwner", { timeout: 20_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    await expect(page.getByTestId("s11-raw")).toBeVisible();
    expect(await signed(page)).toBe(0);
    return;
  }
  const payment = packedPayment(vaultPda(multisigPda(RECIPIENT), 0), { create: mode === "create",
    arbitraryRecipient: mode === "changed", baseRecipient: mode === "changed" });
  const list = page.getByTestId("s11-actions");
  const detail = page.getByTestId("s11-token-payment");
  await expect(detail).toContainText("Token-2022 · 6 decimals", { timeout: 20_000 });
  for (const key of [payment.source, payment.target, payment.owner, payment.vault, payment.mint, token2022])
    await expect(list).toContainText(key);
  await expect(detail).toContainText(mode === "changed" ? "owner can change" : "fixed");
  expect((await sheet.innerText()).replace(/[,\s]/g, "")).toContain("9007199254.740993");
  expect(await list.evaluate(el => [el, ...el.querySelectorAll("li")].filter(item =>
    item.scrollWidth > item.clientWidth + 1).map(item => [item.className, item.clientWidth, item.scrollWidth]))).toEqual([]);
  expect(await detail.evaluate(el => [...el.querySelectorAll("button")].map(item => {
    const r = item.getBoundingClientRect();
    return r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth;
  }))).toEqual([true, true, true]);
  expect(await signed(page)).toBe(0);
  if (await page.getByTestId("s11-ack").isVisible()) await page.getByTestId("s11-ack").check();
  await hold(page);
  if (mode === "changed") {
    await expect(page.getByTestId("s11-wallet")).toBeVisible();
    await page.evaluate(() => (window as unknown as { changeTokenOwner(): void }).changeTokenOwner());
  }
  await expect(page.getByTestId("s11-result")).toContainText(mode === "changed" ? "Not sent" : "Voted to approve", { timeout: 15_000 });
  expect(await signed(page)).toBe(1);
  expect(await page.evaluate(() =>
    (window as unknown as { storedCheck: { sent: string[] } }).storedCheck.sent.length)).toBe(mode === "changed" ? 0 : 1);
});

for (const mode of ["pair", "repeat", "changed", "provider switch"] as const) test("stored two-payment review " + mode, async ({ page }) => {
  await boot(page);
  let directoryReads = 0;
  if (mode === "pair") {
    await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1",
      JSON.stringify({ version: 1, network: "mainnet-beta", serverUrl: location.origin })));
    await page.route("**/v1/squadrons/*/agent", route => {
      directoryReads++;
      return route.fulfill({ status: 503, json: { error: { code: "SQUADRON_UNAVAILABLE" } } });
    });
  }
  await page.addInitScript(value => { Object.assign(window, { storedPayment: value }); }, mode === "repeat" ? "repeat" : "pair");
  await page.route("**/features/sign/devStack.ts*", route => route.fulfill({
    contentType: "application/javascript",
    body: 'export { createLocalStack } from "/src/features/sign/e2e/swapStack.ts";',
  }));
  await visit(page, `/s/${RECORDED}/proposals/1/sign/approve`);
  const sheet = page.getByTestId("s11");
  await expect(sheet).toContainText(mode === "repeat" ? "2 transfers to 1 account" : "Send to 2 addresses", { timeout: 20_000 });
  await expect(sheet).toContainText("Transfer total");
  await expect(sheet).toContainText("2.000000001 SOL");
  const list = page.getByTestId("s11-actions");
  await expect(list).toContainText("All 2 actions");
  await expect(page.getByTestId("s11-action-0")).toContainText(RECIPIENT);
  await expect(page.getByTestId("s11-action-1")).toContainText(mode === "repeat" ? RECIPIENT : TREASURER);
  expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  if (mode === "repeat") {
    await expect(list).toContainText("A destination appears more than once");
    expect(await signed(page)).toBe(0);
    return;
  }
  type Browser = { storedCheck: { sent: string[]; statusReads: number; changeRecipient(): void }; restoreProvider: () => void };
  if (mode === "provider switch") await page.evaluate(() => {
    const browser = window as unknown as Browser;
    const original = window.fetch;
    browser.restoreProvider = () => { window.fetch = original; };
    window.fetch = async (input, init) => {
      if (browser.storedCheck.statusReads > 0 && String(input) === "https://test-vault-b.invalid") {
        const { id } = JSON.parse(String(init?.body));
        return Response.json({ jsonrpc: "2.0", id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
      }
      return original(input, init);
    };
  });
  await hold(page);
  if (mode === "provider switch") {
    const receipt = () => page.evaluate(() => Object.keys(localStorage)
      .filter(k => k.startsWith("opensquadron.sign.pending.v1:")).map(k => localStorage.getItem(k)));
    await expect(page.getByTestId("s11-error-line")).toContainText("Check both providers", { timeout: 15_000 });
    const saved = await receipt();
    expect(saved).toHaveLength(1);
    await page.getByTestId("s11-check-status").click();
    await expect(page.getByTestId("s11-pending-network")).toContainText("Couldn’t verify the network");
    expect(await receipt()).toEqual(saved);
    expect(await page.evaluate(() => (window as unknown as Browser).storedCheck.statusReads)).toBe(1);
    await page.evaluate(() => (window as unknown as Browser).restoreProvider());
    await page.getByTestId("s11-recheck").click();
    await expect(page.getByTestId("s11-result")).toContainText("Voted to approve");
    expect(await page.evaluate(() => (window as unknown as Browser).storedCheck.statusReads)).toBe(2);
    expect(await receipt()).toEqual([]);
  }
  if (mode === "changed") {
    await expect(page.getByTestId("s11-wallet")).toBeVisible();
    await page.evaluate(() => (window as unknown as Browser).storedCheck.changeRecipient());
  }
  await expect(page.getByTestId("s11-result")).toContainText(mode === "changed" ? "Not sent" : "Voted to approve", { timeout: 15_000 });
  expect(await signed(page)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as Browser).storedCheck.sent.length)).toBe(mode === "changed" ? 0 : 1);
  expect(directoryReads).toBe(0);
});

test("phone review expands every action above a stable hold and preserves the reviewed state", async ({ page }, info) => {
  await boot(page);
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  const panel = page.getByTestId("s11");
  const expand = page.getByTestId("s11-expand");
  const confirm = page.getByTestId("s11-hold");
  const details = page.getByRole("region", { name: "Proposal details and warnings" });
  await expect(confirm).toBeEnabled({ timeout: 25_000 });
  if (info.project.name === "desktop") {
    await expect(expand).toBeHidden();
    await expect(panel).toContainText("Close a short SOL-PERP position on Jupiter");
    await expect(details).toContainText("Size 241.85 USD");
    return;
  }
  await expect(expand).toBeVisible();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  const viewport = page.viewportSize()!;
  const sheet = (await panel.boundingBox())!;
  expect(sheet.height).toBeLessThanOrEqual(0.52 * viewport.height);
  expect(sheet.y + sheet.height).toBeCloseTo(viewport.height, 0);
  const button = (await confirm.boundingBox())!;
  expect(button.y + button.height / 2).toBeGreaterThanOrEqual(viewport.height * 0.8);
  expect(button.height).toBeGreaterThanOrEqual(48);
  expect((await expand.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const checkReview = async () => {
    const body = (await details.boundingBox())!;
    const control = (await confirm.boundingBox())!;
    expect(body.height).toBeGreaterThanOrEqual(72);
    expect(body.y + body.height).toBeLessThanOrEqual(control.y + 1);
    expect(control.y + control.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
    expect(await details.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await details.evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await details.evaluate(el => el.clientHeight + el.scrollTop >= el.scrollHeight - 1)).toBe(true);
    await details.evaluate(el => { el.scrollTop = 0; });
    await expect(confirm).toBeEnabled();
  };
  await checkReview();
  await expand.tap();
  await expect(expand).toHaveAttribute("aria-expanded", "true");
  expect((await panel.boundingBox())!.height).toBeGreaterThan(sheet.height);
  await checkReview();
  await expand.tap();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await page.setViewportSize({ width: 320, height: 568 });
  await checkReview();
  await expand.tap();
  await checkReview();
  expect(await signed(page)).toBe(0);
});

test("lifting a real touch after the wallet opens does not tap Back or invalidate a signature", async ({ page }, info) => {
  if (info.project.name !== "phone") return;
  await boot(page, {}, "wallet", undefined, 6_000);
  await visit(page, `/s/${RECORDED}/proposals/6/sign/approve`);
  const button = page.getByTestId("s11-hold");
  await expect(button).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByTestId("s11-expand")).toBeVisible();
  await page.evaluate(() => {
    document.addEventListener("click", event => {
      const el = event.target as Element;
      document.documentElement.dataset.lastTap = el.closest("button")?.dataset.testid ?? el.tagName;
    }, { capture: true, once: true });
  });
  const session = await page.context().newCDPSession(page);
  const rect = (await button.boundingBox())!;
  const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  try {
    await expect(page.getByTestId("s11-wallet")).toBeVisible();
  } finally {
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await session.detach();
  }
  await page.clock.runFor(450);
  expect(await page.evaluate(() => document.documentElement.dataset.lastTap)).not.toBe("s11-back");
  await expect(page.getByTestId("s11-wallet")).toBeVisible({ timeout: 500 });
  await page.clock.runFor(6_000);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  expect(await signed(page)).toBe(1);
});

for (const binding of ["devnet", "old"] as const) {
  test("pending " + binding + " approval cannot expire or reopen the wallet on Mainnet", async ({ page }) => {
    await boot(page, {}, "wallet");
    const route = "/s/" + RECORDED + "/proposals/6/sign/approve";
    await visit(page, route);
    await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 20_000 });
    const held = await page.evaluate(network => {
      const signer = (window as unknown as { __opensquadronLocalChain: { signer: string } }).__opensquadronLocalChain.signer;
      const multisig = location.pathname.split("/")[2];
      const key = "opensquadron.sign.pending.v1:" + multisig + ":" + signer;
      const raw = JSON.stringify([{
        v: 1, multisig, signer, index: "6", action: "approve",
        signature: "1".repeat(63) + "2", createdAt: Date.now(), lastValidBlockHeight: 1,
        ...(network === "old" ? {} : { network }),
      }]);
      localStorage.setItem(key, raw);
      return { key, raw };
    }, binding);
    await visit(page, route);
    const notice = page.getByTestId("s11-pending-network");
    await expect(notice).toContainText(binding === "devnet" ? "Devnet" : "older receipt", { timeout: 15_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    if (binding === "devnet") {
      await page.getByTestId("s11-recheck").click();
      await expect(notice).toContainText("Switch to Devnet");
    } else {
      await expect(page.getByTestId("s11-recheck")).toContainText("Signed on Mainnet");
    }
    expect(await page.evaluate(key => localStorage.getItem(key), held.key)).toBe(held.raw);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  });
}

type AccessBrowser = { accessFixture: { sends: number; register(): void } };
type Directory = "known" | "absent" | "offline" | "standalone";
async function externalChange(page: Page, verb: "approve" | "approve-and-execute" | "execute" | "reject" | "cancel",
  change: "member" | "spend" | "revoke", directory: Directory, delayMs = 200) {
  await boot(page, {}, "wallet", undefined, delayMs);
  await page.emulateMedia({ colorScheme: directory === "offline" ? "light" : "dark", reducedMotion: "reduce" });
  await page.addInitScript(({ change, approved, configured }) => {
    Object.assign(window, { accessChange: change, accessApproved: approved });
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", serverUrl: configured ? location.origin : "",
    }));
  }, { change, approved: verb === "execute" || verb === "cancel", configured: directory !== "standalone" });
  await page.route("**/features/sign/devStack.ts*", route => route.fulfill({
    contentType: "application/javascript", body: 'export { createLocalStack } from "/src/features/sign/e2e/accessStack.ts";',
  }));
  const service = { reads: 0, mode: directory };
  const multisig = multisigPda(RECIPIENT);
  await page.route("**/v1/squadrons/*/agent", async route => {
    const request = route.request();
    expect(request.url()).toMatch(new RegExp("/v1/squadrons/" + multisig + "/agent$"));
    expect(request.method()).toBe("GET");
    expect(request.headers().authorization).toBeUndefined();
    service.reads++;
    if (service.mode === "known") return route.fulfill({ json: {
      multisig, key: TREASURER, label: "Test assistant", state: "paused", mode: "rule", provider: "none",
      duties: ["watch"], createdAt: 123, rentLamports: "3000000", proposalsCreated: 3,
    } });
    if (service.mode === "absent") return route.fulfill({ status: 404, json: { error: { code: "AGENT_NOT_FOUND" } } });
    return route.fulfill({ status: 503, json: { error: { code: "SQUADRON_UNAVAILABLE" } } });
  });
  await visit(page, `/s/${RECORDED}/proposals/1/sign/${verb}`);
  return service;
}

async function checkGrant(page: Page, label: string) {
  const list = page.getByTestId("s11-access");
  await expect(list).toContainText(label, { timeout: 18_000 });
  await expect(list).toContainText(TREASURER);
  expect(await list.evaluate(el => [el, ...el.querySelectorAll("li")].every(node =>
    node.scrollWidth <= node.clientWidth + 1))).toBe(true);
  expect(await list.locator("li button").evaluateAll(rows => rows.map(row => {
    const box = row.getBoundingClientRect();
    return box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth;
  }))).toEqual([true]);
}
async function checkAgentBlocked(page: Page) {
  await expect(page.getByTestId("s11-access-block")).toContainText("OpenSquadron limits agents to proposing.");
  await expect(page.getByTestId("s11-access")).toContainText("Agent · proposal access only");
  await expect(page.getByTestId("s11-access-check")).toHaveCount(0);
  await expect(page.getByTestId("s11-ack")).toHaveCount(0);
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  expect(await signed(page)).toBe(0);
  expect(await page.evaluate(() => (window as unknown as AccessBrowser).accessFixture.sends)).toBe(0);
}

for (const verb of ["approve", "approve-and-execute", "execute"] as const) {
  test("external grants block known nonmember " + verb, async ({ page }) => {
    const service = await externalChange(page, verb, "member", "known");
    await checkGrant(page, "Vote · Execute");
    await checkAgentBlocked(page);
    expect(service.reads).toBe(1);
  });
}

test("external grants block standalone spending by an agent already in the roster", async ({ page }) => {
  const service = await externalChange(page, "approve", "spend", "standalone");
  await checkGrant(page, "Spend directly");
  await checkAgentBlocked(page);
  expect(service.reads).toBe(0);
});

test("external grants retry identifies a registered nonmember and removes manual fallback", async ({ page }) => {
  const service = await externalChange(page, "approve", "member", "offline");
  await checkGrant(page, "Vote · Execute");
  await expect(page.getByTestId("s11-access-block")).toContainText("Verify who controls each key");
  service.mode = "known";
  await page.getByTestId("s11-access-check").getByRole("button", { name: "Retry" }).click();
  await checkAgentBlocked(page);
  expect(service.reads).toBe(2);
});

for (const directory of ["standalone", "offline"] as const) {
  test("external grants require a separate warning and deliberate hold for " + directory, async ({ page }) => {
    const service = await externalChange(page, "approve", "member", directory);
    await checkGrant(page, "Vote · Execute");
    if (directory === "offline") {
      await expect(page.getByTestId("s11-access-block")).toContainText("Verify who controls each key");
      await expect(page.getByTestId("s11-hold")).toHaveCount(0);
      await expect(page.getByTestId("s11-ack")).toHaveCount(0);
      const verify = page.getByRole("button", { name: "I verified who controls this key" });
      await verify.focus();
      await verify.press("Enter");
    }
    await expect(page.getByTestId("s11-hold")).toBeDisabled();
    await page.getByTestId("s11-ack").check();
    await hold(page);
    await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
    expect(await signed(page)).toBe(1);
    expect(await page.evaluate(() => (window as unknown as AccessBrowser).accessFixture.sends)).toBe(1);
    expect(service.reads).toBe(directory === "offline" ? 1 : 0);
  });
}

test("external grants catch a registration even while the wallet is open", async ({ page }) => {
  const service = await externalChange(page, "approve", "member", "absent", 1500);
  await checkGrant(page, "Vote · Execute");
  await page.getByTestId("s11-ack").check();
  await hold(page);
  await expect(page.getByTestId("s11-wallet")).toBeVisible();
  await page.evaluate(() => (window as unknown as AccessBrowser).accessFixture.register());
  await expect(page.getByTestId("s11-result")).toContainText("Not sent", { timeout: 15_000 });
  await expect(page.getByTestId("s11-error-line")).toContainText("OpenSquadron limits agents to proposing");
  expect(await signed(page)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as AccessBrowser).accessFixture.sends)).toBe(0);
  expect(service.reads).toBe(1);
});

for (const verb of ["reject", "cancel", "revoke"] as const) {
  test("external grants keep " + verb + " usable without a directory lookup", async ({ page }) => {
    const service = await externalChange(page, verb === "revoke" ? "approve" : verb, verb === "revoke" ? "revoke" : "spend", "offline");
    if (verb === "revoke") await page.getByTestId("s11-ack").check();
    await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 18_000 });
    await expect(page.getByTestId("s11-access")).toHaveCount(0);
    await hold(page);
    await expect(page.getByTestId("s11-result")).toContainText(
      verb === "reject" ? "Rejected" : verb === "cancel" ? "Cancelled" : "Approved", { timeout: 15_000 });
    expect(service.reads).toBe(0);
    expect(await signed(page)).toBe(1);
  });
}

test("external grants stop a held approval if an agent appears after manual verification", async ({ page }) => {
  const service = await externalChange(page, "approve", "member", "offline");
  await checkGrant(page, "Vote · Execute");
  await page.getByRole("button", { name: "I verified who controls this key" }).click();
  await page.getByTestId("s11-ack").check();
  const button = page.getByTestId("s11-hold");
  await expect(button).toBeEnabled();
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  try {
    await page.evaluate(() => (window as unknown as AccessBrowser).accessFixture.register());
    await expect(page.getByTestId("s11-access-block").or(page.getByTestId("s11-error-line")))
      .toContainText("OpenSquadron limits agents to proposing");
  } finally {
    await page.mouse.up();
  }
  await expect(button).toHaveCount(0);
  expect(await signed(page)).toBe(0);
  expect(await page.evaluate(() => (window as unknown as AccessBrowser).accessFixture.sends)).toBe(0);
  expect(service.reads).toBe(1);
});
