import { expect, test, type Page } from "@playwright/test";
import { VersionedTransaction } from "@solana/web3.js";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import { draftPath, type DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { ledgerData } from "../ledger.ts";
import { decodeVaultMessage } from "../engine/build.ts";
import { injectWallet } from "./wallet.ts";

const member = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const multisig = ledgerData().snapshot.multisig;
const harness = "/src/features/hedge/e2e/harness.html";
function hash(update: Partial<DraftPerpOrderInput> = {}, ttl = 90000) {
  const args: DraftPerpOrderInput = { multisig, op: "open", venue: "jupiter", side: "short", symbol: "SOL",
    vaultIndex: 0, notionalUsd: "112.123456", collateralUsd: "45.123456", maxSlippageBps: 25, ...update };
  return "#" + draftPath(multisig, { tool: "draft_perp_order", args }).split("#")[1] + "&expiresAt=" + (Date.now() + ttl);
}
const signed = (page: Page) => page.evaluate(() => (window as unknown as { __s20Signed: string[] }).__s20Signed);
async function hold(page: Page) {
  await page.getByTestId("s20-hold").hover();
  await page.mouse.down();
  await page.waitForTimeout(1450);
  await page.mouse.up();
}
test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
});

test("the draft's explicit USD and USDC amounts and 25 bps survive review and the decoded proposal", async ({ page }) => {
  await injectWallet(page, member);
  await page.goto(harness + hash());
  const card = page.getByTestId("open-draft");
  await expect(card).toContainText("112.123456 USD");
  await expect(card).toContainText("45.123456 USDC");
  await expect(card).toContainText("25 bps");
  await expect(page.getByTestId("s20-ratio-input")).toHaveCount(0);
  await card.getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("s20-order")).toContainText("129.675 USD");
  expect(await signed(page)).toHaveLength(0);
  await hold(page);
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #3 created");
  const wires = await signed(page);
  expect(wires).toHaveLength(1);
  const message = VersionedTransaction.deserialize(Buffer.from(wires[0]!, "base64")).message;
  const ix = message.compiledInstructions.find(x => message.staticAccountKeys[x.programIdIndex]?.toBase58() === SQUADS_PROGRAM_ID &&
    squadsInstructionName(Uint8Array.from(x.data)) === "vault_transaction_create")!;
  const body = Buffer.from(ix.data);
  expect(body[8]).toBe(0);
  expect(decodeVaultMessage(Uint8Array.from(body.subarray(14, 14 + body.readUInt32LE(10))))).toMatchObject([
    { kind: "perp.open", venue: "jupiter", market: "SOL", side: "short", sizeUsd: "112.123456",
      limitPrice: "129.675", collateral: { amount: "45.123456" } },
  ]);
  expect(message.compiledInstructions.some(x => squadsInstructionName(Uint8Array.from(x.data)) === "proposal_approve")).toBe(false);
  await page.getByRole("button", { name: "Review proposal #3" }).click();
  await page.waitForURL(/\/proposals\/3$/);
});

test("invalid drafts stay blocked and a replacement tears down the old signing sheet", async ({ page }) => {
  await injectWallet(page, member);
  await page.goto(harness + hash());
  const card = page.getByTestId("open-draft");
  await card.getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  await page.evaluate(h => { window.location.hash = h; }, hash({ symbol: "ETH" }));
  await expect(card).toContainText("only opens SOL shorts");
  await expect(card.getByRole("button", { name: "Review proposal" })).toBeDisabled();
  await expect(page.getByTestId("s20-hold")).toBeHidden();
  await expect(page.getByTestId("s20-hold")).toBeDisabled();
  await expect(page.getByTestId("s20-order")).toHaveCount(0);
  await page.evaluate(h => { window.location.hash = h; }, hash({}, -1));
  await expect(card).toContainText("expired");
  await expect(page.getByTestId("s20-ratio-input")).toHaveCount(0);
  expect(await signed(page)).toHaveLength(0);
  await card.getByRole("link", { name: /Discard draft/ }).click();
  await expect(page.getByTestId("s20-ratio-input")).toBeVisible();
});

test("a history change during the wallet prompt stops release even before another router event", async ({ page }) => {
  await injectWallet(page, member, true);
  await page.goto(harness + hash());
  await page.getByTestId("open-draft").getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  await hold(page);
  await page.waitForFunction(() => "__s20Release" in window);
  await page.evaluate(h => {
    history.replaceState(null, "", h);
    (window as unknown as { __s20Release: () => void }).__s20Release();
  }, hash({ collateralUsd: "55" }));
  await expect(page.getByTestId("s20-sign-error-reason")).toContainText("Review a fresh proposal");
  await expect(page.getByTestId("perps-result")).toHaveCount(0);
});
