/**
 * Consolidated S11 signing flows on the development fixture chain with an injected wallet at
 * desktop (1280x800) and phone (390x844) widths:
 * - Approve -> countdown -> execute simulation gate -> Execute -> keeper settlement (filled, refunded, failed)
 * - Danger-flag acknowledgement gate
 * - Two-endpoint mismatch fail-closed (initial and mid-hold re-check)
 * - Failed execute simulation blocks execute
 * - Reject, wallet refusal, and retry recovery
 * - Watch-only mode blocks voting
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  FIXTURE_MULTISIG,
  assertNoHorizontalOverflow,
  bootFixturePage,
  holdToConfirm,
  setWalletReject,
  steerLocalChain,
  walletSignedCount,
} from "./support/page.ts";

async function approveThenExecute(page: Page): Promise<void> {
  await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/6/sign`);
  await expect(page.getByTestId("sign-strip")).toBeVisible({ timeout: 30_000 });
  // Time lock is 600 s, so Approve and execute is not offered.
  await expect(page.getByTestId("sign-approve-execute")).toHaveCount(0);
  await page.getByTestId("sign-approve").click();
  await expect(page.getByTestId("s11")).toBeVisible();
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 15_000 });
  await holdToConfirm(page);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  await expect(page.getByTestId("s11-countdown")).toContainText(/Unlocks\sin\s(10:00|9:5\d)/);
  await expect(page.getByTestId("s11-formation")).toContainText(/2\sof\s2/);
  await page.getByTestId("s11-done").click();
  await expect(page.getByTestId("s11")).toBeHidden();
  await expect(page.getByTestId("sign-dock-countdown")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("sign-execute")).toHaveCount(0);

  await page.clock.fastForward("10:02");
  await expect(page.getByTestId("sign-execute")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("sign-execute").click();
  await expect(page.getByTestId("s11-exec-check")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to execute");
  await holdToConfirm(page);
  await expect(page.getByTestId("s11-result")).toContainText("Executed", { timeout: 15_000 });
  await expect(page.getByTestId("s11-step-request")).toHaveAttribute("data-state", "done");
  await expect(page.getByTestId("s11-step-keeper")).toHaveAttribute("data-state", "now", { timeout: 10_000 });
  expect(await walletSignedCount(page)).toBe(2);
}

test.describe("S11 signing flows with injected wallet", () => {
  test("approve, countdown, execute, and keeper fill", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: { settlement: "filled" } });
    await approveThenExecute(page);
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "done", { timeout: 15_000 });
    await expect(page.getByTestId("s11-step-fill")).toContainText("Filled");
    await assertNoHorizontalOverflow(page);
    harness.assertClean();
  });

  test("execute and keeper refund", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: { settlement: "refunded" } });
    await approveThenExecute(page);
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toContainText("Refund pending", { timeout: 15_000 });
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toContainText("Refunded", { timeout: 15_000 });
    harness.assertClean();
  });

  test("execute and keeper failure", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: { settlement: "failed" } });
    await approveThenExecute(page);
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "stop", { timeout: 15_000 });
    await expect(page.getByTestId("s11-step-fill")).toContainText("Failed");
    harness.assertClean();
  });

  test("endpoint reads that disagree keep hold locked and sign nothing", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: { mismatch: true } });
    await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    expect(await walletSignedCount(page)).toBe(0);
    harness.assertClean();
  });

  test("mid-hold endpoint disagreement past re-check age blocks wallet", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: {} });
    await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 30_000 });
    await steerLocalChain(page, { mismatch: true });
    await page.clock.fastForward("00:25");
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 15_000 });
    await expect(page.getByTestId("s11-wallet")).toHaveCount(0);
    expect(await walletSignedCount(page)).toBe(0);
    harness.assertClean();
  });

  test("failed execute simulation keeps execute blocked", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: { executeFails: true } });
    await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/6/sign`);
    await page.getByTestId("sign-approve").click({ timeout: 30_000 });
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
    await page.getByTestId("s11-done").click();
    await page.clock.fastForward("10:02");
    await page.getByTestId("sign-execute").click({ timeout: 15_000 });
    await expect(page.getByTestId("s11-blocked")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    harness.assertClean();
  });

  test("reject with wallet closed recovers on retry", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: {} });
    await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/6/sign`);
    await page.getByTestId("sign-reject").click({ timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to reject", { timeout: 15_000 });
    await setWalletReject(page, true);
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-result")).toContainText("Not sent", { timeout: 15_000 });
    await expect(page.getByTestId("s11-error-line")).toHaveText("The wallet closed before signing.");
    await setWalletReject(page, false);
    await page.getByTestId("s11-retry").click();
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-result")).toContainText("Rejected", { timeout: 15_000 });
    harness.assertClean();
  });

  test("danger flag holds approve behind explicit acknowledgement", async ({ page }) => {
    const harness = await bootFixturePage(page, { clock: true, scenario: {} });
    await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/7/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toContainText("anyway", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toBeDisabled();
    await page.getByTestId("s11-ack").check();
    await expect(page.getByTestId("s11-hold")).toBeEnabled();
    harness.assertClean();
  });

  test("watch-only mode blocks voting with no hold offered", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "watch" });
    await page.goto(`/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-blocked")).toContainText("Connect a wallet to vote", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    harness.assertClean();
  });
});
