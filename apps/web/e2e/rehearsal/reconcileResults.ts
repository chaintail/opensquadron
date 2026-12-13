/** Exercise the real finalized transaction checks and the selected account, including failure modes. */
import { expect, type Page } from "@playwright/test";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { activate } from "./requestSteps.ts";
import { existing, units, type Round } from "./reconcileLedger.ts";

export async function inspectReceipt(page: Page, r: Round, signature: string, slot: number, touch: boolean, payer = false) {
  const { run, history } = r;
  const address = (payer ? run.ledger.source : run.destination).toBase58();
  const group = payer ? r.chain.multisig : r.receiver;
  const current = page.getByTestId("s15-transfer-current");
  const item = current.getByTestId("s15-transfer-record");
  const net = current.getByTestId("s15-transfer-net");
  const amount = current.getByTestId("s15-transfer-net-amount");
  const direct = current.getByTestId("s15-transfer-amount");
  const input = page.getByTestId("s15-transfer-input");
  const press = (id: string) => activate(page.getByTestId("s15-transfer-" + id), touch);
  const key = (s: string) => history.reads.filter(read => read.key === s);
  const expectedPair = [false, true];
  await page.goto("/s/" + group + "/activity");
  // The account picker is available before Activity inserts its filters. Tap its final position.
  // The receiving multisig did not execute a proposal of its own.
  if (payer) await expect(page.getByTestId("s15-list")).toContainText("1.000001 USDC");
  else await expect(page.getByTestId("s15-empty")).toBeVisible();
  await activate(page.getByTestId("s15-vault-transfers"), touch);
  await expect(page.getByTestId("s15-transfers")).toBeVisible();
  if (!payer) await page.getByTestId("s15-transfer-vault").selectOption("7");
  await press("tokens");
  await page.getByTestId("s15-transfer-token").selectOption(address);
  await expect(page.getByTestId("s15-transfers")).toContainText(address);
  await assertNoHorizontalOverflow(page);

  async function check(s: string) {
    const calls = key(s).length;
    await input.fill(s);
    await press("check");
    await expect.poll(() => key(s).slice(calls).map(req => req.secondary).sort()).toEqual(expectedPair);
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(s);
    await expect(direct).toHaveCount(0);
    await expect(current.getByTestId("s15-transfer-direction")).toHaveCount(0);
    await expect(current).not.toContainText(/request paid|invoice paid|settled/i);
  }

  async function observed() {
    await expect(item).toContainText("Slot " + slot);
    await expect(item.getByTestId("s15-transfer-explanation")).toContainText("single direct instruction");
    if (!payer && run.prior === null) {
      await expect(current.getByTestId("s15-transfer-net-unknown")).toContainText("No starting balance");
      await expect(net).toHaveCount(0);
      return;
    }
    const sign = payer ? "−" : "+";
    await expect(amount).toHaveText(sign + "1.000001 tokens");
    await net.locator("summary").click();
    const before = payer ? 4_000_000n : existing;
    await expect(net.locator("dd")).toHaveText([String(before), String(before + (payer ? -units : units)), sign + units]);
    await expect(net).toContainText(address);
    await assertNoHorizontalOverflow(page);
  }

  if (!payer) {
    const vote = history.signatures()[2]!;
    await check(vote);
    await expect(item).toContainText("does not reference the selected account");
    await expect(net).toHaveCount(0);
    for (const [fault, reason] of [
      ["lag", "may be pending"], ["failed", "transaction failed"], ["missing", "complete balance history"],
      ...run.prior === null ? [] : [["disagree", "disagree"] as const],
    ] as const) {
      history.fault = fault;
      await check(signature);
      await expect(item).toContainText(reason);
      await expect(net).toHaveCount(0);
      delete history.fault;
    }
  }
  await check(signature);
  await observed();
  expect(await page.evaluate(() => JSON.stringify([location.href, window.history.state, localStorage, sessionStorage]))).not.toContain(signature);
  if (payer) return;

  // Recheck the same evidence through the account history, without adding it to a total.
  const references = key(address).length;
  await press("recent");
  await expect(current).toContainText("Latest references");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText(signature);
  expect(key(address).slice(references).map(row => row.secondary).sort()).toEqual(expectedPair);
  await observed();
  await expect(page.getByTestId("s15-transfer-earlier").getByTestId("s15-transfer-record")).toBeHidden();
  history.fault = "duplicate";
  await press("refresh");
  await expect(current.getByRole("alert")).toContainText("invalid");
  await expect(item).toHaveCount(0);
  await expect(net).toHaveCount(0);
  delete history.fault;
  await check(signature);
  await observed();
  r.check("executed");
}
