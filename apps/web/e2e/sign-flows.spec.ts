/**
 * Consolidated S11 signing flows on the development fixture chain with a real Ed25519 injected
 * wallet at desktop (1280x800) and phone (390x844) widths:
 * - Approve -> countdown -> execute simulation gate -> Execute -> keeper settlement (filled, refunded, failed)
 * - Unknown-instruction hard refusal (no acknowledgement path) with reject still open (AND-01)
 * - Known danger-flag acknowledgement gate
 * - Two-endpoint mismatch fail-closed (initial and mid-hold re-check)
 * - Failed execute simulation blocks execute
 * - Reject, wallet refusal, and retry recovery
 * - Watch-only mode blocks voting
 */
import { Keypair } from "@solana/web3.js";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  FIXTURE_MULTISIG,
  assertNoHorizontalOverflow,
  bootFixturePage,
  openFixturePage,
  holdToConfirm,
} from "./support/page.ts";
import type { LocalSignScenario } from "./support/page.ts";
import { attachEd25519Wallet } from "./support/wallet.ts";

interface SignFlowScenario extends LocalSignScenario {
  market?: "pass" | "stop" | "missing";
  changed?: boolean;
  signer?: string;
}

const testEndpoints = ["https://independent-a.test", "https://independent-b.test"] as const;
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const otherGenesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

async function bootSignPage(page: Page, scenario: SignFlowScenario = {}, wrongNetwork = false) {
  const kp = Keypair.generate();
  const harness = await bootFixturePage(page, { identity: "none", clock: true });
  await page.addInitScript(
    (s) => {
      (globalThis as { __opensquadronLocalChain?: unknown }).__opensquadronLocalChain = s;
    },
    // Freeze the baseline at the reviewed order price. The static portfolio snapshot
    // has no current market by design. Missing and changed marks have their own cases.
    { market: "pass" as const, ...scenario, signer: kp.publicKey.toBase58() },
  );
  await page.addInitScript(([rpcPrimary, rpcSecondary]) => {
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({ version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary }));
  }, testEndpoints);
  const networkChecks: string[] = [];
  for (const [i, endpoint] of testEndpoints.entries()) {
    await page.route(endpoint + "/**", async (route) => {
      if (route.request().method() !== "POST") return route.abort();
      const data = route.request().postDataJSON();
      if (data?.method !== "getGenesisHash") return route.abort();
      networkChecks.push(endpoint);
      return route.fulfill({ json: { jsonrpc: "2.0", id: data.id, result: i === 1 && wrongNetwork ? otherGenesis : genesis } });
    });
  }
  const callsAtWallet: number[] = [];
  const wallet = await attachEd25519Wallet(page, kp, {
    name: "Squadron Wallet",
    beforeSign() { callsAtWallet.push(networkChecks.length); },
  });
  return { harness, wallet, networkChecks, callsAtWallet, signer: kp.publicKey.toBase58() };
}

async function steerSignChain(page: Page, scenario: SignFlowScenario): Promise<void> {
  await page.evaluate((s) => {
    const g = globalThis as { __opensquadronLocalChain?: SignFlowScenario };
    const prev = g.__opensquadronLocalChain;
    g.__opensquadronLocalChain = prev?.signer ? { ...prev, ...s } : s;
  }, scenario);
}

type SignPage = Awaited<ReturnType<typeof bootSignPage>>;

/** Each action checks both genesis hashes before wallet handoff, after the wallet returns,
 * after the initial send and before accepting a terminal signature status. Preserve each
 * pair independently so duplicate calls to one provider cannot offset omissions later. */
function expectNetworkChecks({ wallet, networkChecks, callsAtWallet }: SignPage, actions: 1 | 2) {
  const perPair = testEndpoints.length;
  const perAction = 4 * perPair;
  const start = (actions - 1) * perAction;
  expect(wallet.signedSignatures).toHaveLength(actions);
  expect(callsAtWallet).toHaveLength(actions);
  expect(callsAtWallet.at(-1)).toBe(start + perPair);
  expect(networkChecks).toHaveLength(start + perAction);
  for (let i = start; i < start + perAction; i += perPair) {
    expect(networkChecks.slice(i, i + perPair).sort()).toEqual([...testEndpoints]);
  }
}

async function approveThenExecute(page: Page, flow: SignPage): Promise<void> {
  await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign`);
  await expect(page.getByTestId("sign-strip")).toBeVisible({ timeout: 30_000 });
  // Time lock is 600 s, so Approve and execute is not offered.
  await expect(page.getByTestId("sign-approve-execute")).toHaveCount(0);
  await page.getByTestId("sign-approve").click();
  await expect(page.getByTestId("s11")).toBeVisible();
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 15_000 });
  await holdToConfirm(page);
  await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
  expectNetworkChecks(flow, 1);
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
  expectNetworkChecks(flow, 2);
}

test.describe("S11 signing flows with injected wallet", () => {
  for (const scenario of ["missing", "stop"] as const) {
    test(`a ${scenario} price requires independent review before a signature`, async ({ page }) => {
      const { harness, wallet, networkChecks } = await bootSignPage(page, { market: scenario });
      await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
      await expect(page.getByTestId("s11-price")).toContainText(
        scenario === "missing" ? "could not be verified" : "outside your 0.50% price tolerance",
      );
      await expect(page.getByTestId("s11-ack")).not.toBeChecked();
      await expect(page.getByTestId("s11-hold")).toBeDisabled();
      expect(wallet.signedSignatures).toHaveLength(0);
      expect(networkChecks).toHaveLength(0);
      harness.assertClean();
    });
  }

  test("approve, countdown, execute, and keeper fill", async ({ page }) => {
    const flow = await bootSignPage(page, { settlement: "filled" });
    await approveThenExecute(page, flow);
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "done", { timeout: 15_000 });
    await expect(page.getByTestId("s11-step-fill")).toContainText("Filled");
    await assertNoHorizontalOverflow(page);
    flow.harness.assertClean();
  });

  test("execute and keeper refund", async ({ page }) => {
    const flow = await bootSignPage(page, { settlement: "refunded" });
    await approveThenExecute(page, flow);
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toContainText("Refund pending", { timeout: 15_000 });
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toContainText("Refunded", { timeout: 15_000 });
    flow.harness.assertClean();
  });

  test("execute and keeper failure", async ({ page }) => {
    const flow = await bootSignPage(page, { settlement: "failed" });
    await approveThenExecute(page, flow);
    await page.clock.fastForward("00:08");
    await expect(page.getByTestId("s11-step-fill")).toHaveAttribute("data-state", "stop", { timeout: 15_000 });
    await expect(page.getByTestId("s11-step-fill")).toContainText("Failed");
    flow.harness.assertClean();
  });

  test("endpoint reads that disagree keep hold locked and sign nothing", async ({ page }) => {
    const { harness, wallet } = await bootSignPage(page, { mismatch: true });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    expect(wallet.signedSignatures).toHaveLength(0);
    harness.assertClean();
  });

  test("mid-hold endpoint disagreement past re-check age blocks wallet", async ({ page }) => {
    const { harness, wallet } = await bootSignPage(page, {});
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toBeEnabled({ timeout: 30_000 });
    await steerSignChain(page, { mismatch: true });
    await page.clock.fastForward("00:25");
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 15_000 });
    await expect(page.getByTestId("s11-wallet")).toHaveCount(0);
    expect(wallet.signedSignatures).toHaveLength(0);
    harness.assertClean();
  });

  test("failed execute simulation keeps execute blocked", async ({ page }) => {
    const { harness } = await bootSignPage(page, { executeFails: true });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign`);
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
    const { harness, wallet } = await bootSignPage(page, {});
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign`);
    await page.getByTestId("sign-reject").click({ timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to reject", { timeout: 15_000 });
    wallet.setReject(true);
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-result")).toContainText("Not sent", { timeout: 15_000 });
    await expect(page.getByTestId("s11-error-line")).toHaveText("The wallet closed before signing.");
    wallet.setReject(false);
    await page.getByTestId("s11-retry").click();
    await holdToConfirm(page);
    await expect(page.getByTestId("s11-rejection")).toContainText("1 of 2 votes to reject", { timeout: 15_000 });
    await expect(page.getByTestId("s11-result")).toContainText("Voted to reject");
    await expect(page.getByTestId("s11-formation")).toHaveCount(0);
    harness.assertClean();
  });

  test("unknown instruction hard-blocks approve with no acknowledgement path while reject stays open", async ({ page }) => {
    const { harness, wallet } = await bootSignPage(page, {});
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/7/sign/approve`);
    await expect(page.getByTestId("s11-blocked")).toContainText("Unknown instruction. Cannot approve or execute.", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    await expect(page.getByTestId("s11-ack")).toHaveCount(0);
    await expect(page.getByTestId("s11-raw")).toBeVisible();
    expect(wallet.signedSignatures).toHaveLength(0);

    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/7/sign/reject`);
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to reject", { timeout: 15_000 });
    await expect(page.getByTestId("s11-hold")).toBeEnabled();
    harness.assertClean();
  });

  test("known danger flag holds approve behind explicit acknowledgement", async ({ page }) => {
    const { harness } = await bootSignPage(page, { changed: true });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toContainText("anyway", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toBeDisabled();
    await page.getByTestId("s11-ack").check();
    await expect(page.getByTestId("s11-hold")).toBeEnabled();
    harness.assertClean();
  });

  test("watch-only mode blocks voting with no hold offered", async ({ page }) => {
    const harness = await bootFixturePage(page, { identity: "watch" });
    await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-blocked")).toContainText("Connect a wallet to vote", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    harness.assertClean();
  });
});

test("an RPC on another network blocks the wallet after the approval hold", async ({ page }) => {
  const { harness, wallet, networkChecks } = await bootSignPage(page, {}, true);
  await openFixturePage(page, `/s/${FIXTURE_MULTISIG}/proposals/6/sign/approve`);
  await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 20_000 });
  await holdToConfirm(page);
  await expect(page.getByTestId("signing-network")).toContainText("different network");
  expect(networkChecks.sort()).toEqual([...testEndpoints]);
  expect(wallet.signedSignatures).toHaveLength(0);
  await assertNoHorizontalOverflow(page);
  harness.assertClean();
});
