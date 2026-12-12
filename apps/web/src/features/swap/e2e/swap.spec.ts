import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { generated } from "@sqds/multisig";
import { TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { decompileStoredMessage } from "@opensquadron/decode";
import { decodeSwapDetails, JUPITER_AGGREGATOR_PROGRAM_ID, USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import { openFixture } from "../../members/tests/openFixture.ts";
import { walletInit } from "../../send/check/fakeWallet.ts";
import { CREATOR, fixture } from "./fixture.ts";

declare global {
  interface Window { swapFixture: ReturnType<typeof fixture>["state"]; __walletSigned?: number }
}

const shots = process.env.SWAP_SHOTS;

async function open(page: Page, which = "default", connect = true, theme = "day") {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  page.on("pageerror", error => console.error("Browser error", error.message));
  if (connect) await page.addInitScript(walletInit, { address: CREATOR });
  await openFixture(page, `/src/features/swap/e2e/harness.html?case=${which}&theme=${theme}`, "swap");
  await expect(page.getByRole("textbox", { name: "You sell" })).toBeVisible();
  if (connect) {
    await page.getByRole("button", { name: "Connect wallet", exact: true }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
}

async function amount(page: Page) {
  await page.getByRole("textbox", { name: "You sell" }).fill("2");
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.032276605 SOL");
}

async function review(page: Page) {
  await amount(page);
  await page.getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("swap-review")).toBeVisible();
}

async function hold(page: Page) {
  const button = page.getByTestId("swap-hold");
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.down("Space");
  await expect(button).toHaveCount(0, { timeout: 4000 });
  await page.keyboard.up("Space");
}

async function noHandoff(page: Page) {
  expect(await page.evaluate(() => [window.__walletSigned ?? 0, window.swapFixture.sent])).toEqual([0, 0]);
}

test("the displayed proposal decodes to the requested swap and its floor", async ({ page }, info) => {
  await open(page, "default", true, info.project.name === "phone" ? "night" : "day");
  await amount(page);
  await expect(page.getByRole("button", { name: "Review proposal" })).toBeEnabled();
  await expect(page.getByText("1DEX", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}.png` });
  await page.getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("swap-hold")).toBeEnabled();
  await expect(page.getByTestId("swap-review")).toContainText("Simulated as vault");
  if (shots && info.project.name === "phone") await page.screenshot({ path: `${shots}/review.png` });
  // Independent decode of the actual simulated Squads proposal bytes, outside the app's review.
  const wire = await page.evaluate(() => window.swapFixture.outer);
  const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
  const calls = TransactionMessage.decompile(tx.message).instructions.filter(ix => ix.programId.toBase58() === SQUADS_PROGRAM_ID);
  expect(calls).toHaveLength(2);
  const [{ args, instructionDiscriminator }] = generated.vaultTransactionCreateStruct.deserialize(calls[0]!.data);
  expect([...instructionDiscriminator]).toEqual(generated.vaultTransactionCreateInstructionDiscriminator);
  expect([...calls[1]!.data.slice(0, 8)]).toEqual(generated.proposalCreateInstructionDiscriminator);
  const swap = decompileStoredMessage(Uint8Array.from(args.transactionMessage), { encoding: "compact" })
    .find(i => i.programId === JUPITER_AGGREGATOR_PROGRAM_ID)!;
  const f = fixture();
  const decoded = decodeSwapDetails(swap, { tokenAccounts: new Map([
    [f.source, { mint: USDC_MINT, decimals: 6 }], [f.destination, { mint: WSOL_MINT, decimals: 9 }],
  ]) });
  expect(decoded?.user).toBe(f.vault);
  expect(decoded?.action.sellAmount).toBe("2");
  expect(decoded?.action.minBuyAmount).toBe("0.032276605");
  await page.getByTestId("swap-hold").click();
  await noHandoff(page);
  await hold(page);
  // The existing fixture wallet returns zero signatures. Never relax production verification for tests.
  await expect(page.getByRole("alert")).toContainText("invalid signature");
  expect(await page.evaluate(() => [window.__walletSigned, window.swapFixture.sent])).toEqual([1, 0]);
});

test("changing the amount clears a quote, vault and flip controls reset the form", async ({ page }) => {
  await open(page, "default", false);
  await amount(page);
  await page.getByRole("radio", { name: "1.00%", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.032114411 SOL");
  await page.getByRole("textbox", { name: "You sell" }).fill("2.00000001");
  await expect(page.getByTestId("swap-minimum")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("6 decimal places");
  await page.getByRole("button", { name: "Switch assets" }).click();
  await expect(page.getByLabel("Sell asset")).toHaveValue("SOL");
  await page.getByRole("button", { name: "50%", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("3.5");
  await expect(page.getByLabel("Buy asset").getByRole("option", { name: "ETH", exact: true })).toHaveCount(1);
  await expect(page.getByLabel("Sell asset").getByRole("option", { name: "ETH", exact: true })).toHaveCount(0);
  await page.getByLabel("From vault").selectOption("1");
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  await noHandoff(page);
});

test("stop requires acknowledgement and drift never reaches the wallet", async ({ page }) => {
  await open(page, "stop");
  await review(page);
  await expect(page.getByTestId("swap-hold")).toBeDisabled();
  await page.getByRole("checkbox").check();
  await page.evaluate(() => { window.swapFixture.drift = true; });
  await hold(page);
  await expect(page.getByRole("alert")).toContainText("no longer matches");
  await noHandoff(page);
});

test("an expired review cannot be signed", async ({ page }) => {
  await open(page);
  await review(page);
  await expect(page.getByTestId("swap-hold")).toBeEnabled();
  await page.clock.setFixedTime(Date.now() + 45_000);
  await expect(page.getByRole("alert")).toContainText("expired");
  await expect(page.getByTestId("swap-hold")).toHaveCount(0);
  await noHandoff(page);
});

test("a stale Jupiter response stays blocked until an explicit fresh quote", async ({ page }) => {
  await open(page, "stale");
  await page.getByRole("textbox", { name: "You sell" }).fill("2");
  await expect(page.getByRole("alert")).toContainText("expired");
  await expect(page.getByRole("button", { name: "Review proposal" })).toHaveCount(0);
  await page.evaluate(() => { window.swapFixture.stale = false; });
  await page.getByRole("button", { name: "Refresh quote" }).click();
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.032276605 SOL");
  await expect(page.getByRole("button", { name: "Review proposal" })).toBeEnabled();
  await noHandoff(page);
});

for (const [which, reason] of [
  ["mismatch", "endpoints disagree"], ["fail", "simulation failed"], ["old-balance", "balance differs"],
] as const) {
  test("no signing after " + which, async ({ page }) => {
    await open(page, which);
    await review(page);
    await expect(page.getByRole("alert")).toContainText(reason);
    await expect(page.getByTestId("swap-hold")).toHaveCount(0);
    await noHandoff(page);
  });
}

test("invalid deep links cannot quote a different vault or token and offer a fresh start", async ({ page }) => {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  for (const [selection, reason] of [
    ["vault=253", /vault is unavailable/], ["vault=0&vault=1", /more than one/],
    ["from=" + CREATOR, /asset to sell is unavailable/], ["from=SOL&to=" + WSOL_MINT, /different assets/],
  ] as const) {
    await openFixture(page, "/src/features/swap/e2e/harness.html?selection=" + encodeURIComponent(selection), "swap");
    await expect(page.getByTestId("swap-selection-error")).toContainText(reason);
    await expect(page.getByRole("textbox", { name: "You sell" })).toHaveCount(0);
    expect(await page.evaluate(() => [window.swapFixture.quotes, window.swapFixture.sent, window.__walletSigned || 0])).toEqual([0, 0, 0]);
  }
  await page.getByRole("button", { name: "Start a new swap" }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  expect(new URL(page.url()).search).toBe("");
});
