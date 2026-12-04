/**
 * WEB-09 acceptance, on the offline page (the ledger data set of ../ledger.ts, fixture chain):
 * - ratio 50% gives the short notional `@opensquadron/risk` computes;
 * - the proposal the planner builds decodes to the planned `perp.open`.
 */
import { expect, test } from "@playwright/test";
import { VersionedTransaction } from "@solana/web3.js";
import { calculateHedgeNotional, compare, divide, multiply } from "@opensquadron/risk";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import { usd } from "@opensquadron/ui-web";
import { decodeVaultMessage } from "../engine/build.ts";
import { LEDGER } from "../ledger.ts";
import { injectWallet } from "./wallet.ts";

const HARNESS = "/src/features/hedge/e2e/harness.html";
const MEMBER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";

/** What risk computes for a ratio: the theoretical short, sized in 0.01 SOL steps at the mark. */
function riskNotional(ratio: string): string {
  const theoretical = calculateHedgeNotional(multiply(LEDGER.heldSol, LEDGER.price), ratio);
  return multiply(divide(theoretical, LEDGER.price, { places: 2, rounding: "halfEven" }), LEDGER.price);
}

async function setRatio(page: import("@playwright/test").Page, value: number) {
  const input = page.getByTestId("s20-ratio-input");
  await input.fill(String(value));
  // A key press and release commits the value the way the keyboard does.
  await input.press(value > 0 ? "ArrowLeft" : "ArrowRight");
  await input.press(value > 0 ? "ArrowRight" : "ArrowLeft");
}

test("ratio 50% gives the short notional risk computes", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(HARNESS);
  await expect(page.getByTestId("s20")).toBeVisible();
  await setRatio(page, 30);
  await expect(page.getByTestId("s20-result-notional")).toHaveAttribute("aria-label", usd(riskNotional("30"), "halfEven"));
  await setRatio(page, 50);
  await expect(page.getByTestId("s20-ratio-value")).toHaveText("50%");
  const expected = usd(riskNotional("50"), "halfEven");
  expect(expected).toBe("$130.00");
  await expect(page.getByTestId("s20-result-notional")).toHaveAttribute("aria-label", expected);
  await expect(page.getByTestId("s20-result-collateral")).toHaveText("43.50 USDC");
  await expect(page.getByTestId("s20-result-leverage")).toHaveText("2.99x");
  await expect(page.getByTestId("s20-result-carry")).toHaveText("−$13.52 yearly");
  await expect(page.getByTestId("s20-result-remaining")).toHaveText("0.9976 SOL");
  await expect(page.getByTestId("s20-scenario--50")).toContainText("−$64.84");
  await expect(page.getByTestId("s20-scenario--50")).toContainText("−$129.84");
});

test("ratio 0% proposes nothing", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(HARNESS);
  await setRatio(page, 0);
  const create = page.getByTestId("s20-create");
  await expect(create).toHaveText("Pick a ratio above 0%");
  await expect(create).toBeDisabled();
});

test("only a venue that can close looks ready", async ({ page }) => {
  await page.goto(HARNESS);
  await expect(page.getByTestId("s20-venue-jupiter-status")).toHaveText("Ready");
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Data only");
  await expect(page.getByTestId("s20-venue-percolator-status")).toHaveText("No close path");
  await expect(page.getByTestId("s20-watch")).toBeVisible();
});

test("the built proposal decodes to the planned perp.open", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(HARNESS);
  await setRatio(page, 50);
  const notional = await page.getByTestId("s20-result-notional").getAttribute("aria-label");
  const create = page.getByTestId("s20-create");
  await expect(create).toBeEnabled();
  await create.click();
  const hold = page.getByTestId("s20-hold");
  await expect(hold).toBeEnabled();
  await expect(page.getByTestId("s20-sign")).toContainText("Checked on this device");
  await hold.hover();
  await page.mouse.down();
  await page.waitForTimeout(1500);
  await page.mouse.up();
  await expect(page.getByTestId("s20-toast")).toHaveText("Proposal #3 created");

  const signed = await page.evaluate(() => (window as unknown as { __s20Signed: string[] }).__s20Signed);
  expect(signed).toHaveLength(1);
  const tx = VersionedTransaction.deserialize(Buffer.from(signed[0]!, "base64"));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const create_ = tx.message.compiledInstructions.find((ix) =>
    keys[ix.programIdIndex] === SQUADS_PROGRAM_ID && squadsInstructionName(Uint8Array.from(ix.data)) === "vault_transaction_create");
  expect(create_).toBeDefined();
  const data = Buffer.from(create_!.data);
  // vault_transaction_create args: vault index u8, ephemeral signers u8, transaction message Vec<u8>, memo
  expect(data[8]).toBe(0);
  const length = data.readUInt32LE(10);
  const actions = decodeVaultMessage(Uint8Array.from(data.subarray(14, 14 + length)));
  expect(actions).toHaveLength(1);
  const open = actions[0]!;
  expect(open.kind).toBe("perp.open");
  if (open.kind !== "perp.open") return;
  expect(open.venue).toBe("jupiter");
  expect(open.market).toBe("SOL");
  expect(open.side).toBe("short");
  expect(compare(open.sizeUsd!, riskNotional("50"))).toBe(0);
  expect(usd(open.sizeUsd!, "halfEven")).toBe(notional);
  expect(open.collateral?.asset.symbol).toBe("USDC");
  expect(compare(open.collateral!.amount, "43.5")).toBe(0);
  await page.waitForURL(/\/proposals\/3$/);
});

test("a refused build shows why and offers nothing to sign (QA-03a MEDIUM-3a)", async ({ page }) => {
  await injectWallet(page, MEMBER);
  // Another proposal lands between the planner's read and the build: the device check refuses.
  await page.addInitScript(() => { (globalThis as { __s20FixtureChain?: unknown }).__s20FixtureChain = { raceIndex: true }; });
  await page.goto(HARNESS);
  await setRatio(page, 50);
  const create = page.getByTestId("s20-create");
  await expect(create).toBeEnabled();
  await create.click();
  const refused = page.getByTestId("s20-sign-refused");
  await expect(refused).toBeVisible();
  await expect(refused).toContainText("Nothing to sign.");
  await expect(refused).not.toHaveText("Nothing to sign.");
  await expect(page.getByTestId("s20-hold")).toHaveCount(0);
});
