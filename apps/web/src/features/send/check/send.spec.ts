/**
 * S07 Send on the fixture data. The numbers are the targets of docs/design/screens/cut1/S07-send.md;
 * the last tests create a proposal through the screen and decode what was sent.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as squads from "@sqds/multisig";
import { decodeStoredMessage } from "@opensquadron/decode";
import { encodeVaultMessage, sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { SignIntent } from "@opensquadron/contracts";
import { READ_AT, RECIPIENT, TREASURER } from "./constants.ts";
import { walletInit } from "./fakeWallet.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PAGE = "/src/features/send/check/harness.html";
const nbsp = (s: string) => s.replace(/ /g, " ");

async function open(page: Page, o: { case?: string; wallet?: boolean } = {}) {
  if (o.wallet !== false) await page.addInitScript(walletInit, { address: TREASURER });
  await page.clock.setFixedTime(READ_AT + 4_000);
  await page.goto(`${PAGE}?case=${o.case ?? "default"}`);
  await page.getByTestId("s07").waitFor();
  if (o.wallet !== false) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
}

async function fillForm(page: Page, amount: string, recipient = RECIPIENT) {
  await page.getByTestId("s07-amount").fill(amount);
  await page.getByTestId("s07-recipient").fill(recipient);
}

async function hold(page: Page, testId: string) {
  const btn = page.getByTestId(testId);
  await expect(btn).toBeEnabled();
  const box = (await btn.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
}

test.describe("numeric targets", () => {
  test("the amount sits in the top 30% of the window and the quick buttons are 44 px or more", async ({ page }, info) => {
    await open(page);
    const vh = page.viewportSize()!.height;
    const amount = (await page.getByTestId("s07-amount").locator("xpath=..").boundingBox())!;
    // Onyx layout.topBar is 72 px (was 60 px in the old look), shifting desktop content down by 12 px.
    const topBarDelta = info.project.name === "desktop" ? (tokens.layout.topBar - 60) / vh : 0;
    expect(amount.y / vh).toBeLessThanOrEqual(0.3 + topBarDelta);
    for (const id of ["s07-quick-25", "s07-quick-50", "s07-quick-max"]) {
      const b = (await page.getByTestId(id).boundingBox())!;
      expect(b.height).toBeGreaterThanOrEqual(tokens.layout.touchTargetIos);
    }
  });

  test("five preview rows, and the create button is anchored where the layout says", async ({ page }, info) => {
    await open(page);
    await expect(page.locator(".s07-row")).toHaveCount(5);
    const create = (await page.getByTestId("s07-create").boundingBox())!;
    const vh = page.viewportSize()!.height;
    if (info.project.name === "phone") expect(Math.abs(create.y + create.height + 16 - vh)).toBeLessThanOrEqual(2);
    else {
      const card = (await page.locator(".s07-preview").boundingBox())!;
      const keyline = (await page.getByTestId("s07-keyline").boundingBox())!;
      expect(create.y + create.height).toBeLessThan(keyline.y);
      expect(card.y + card.height - (keyline.y + keyline.height)).toBeLessThanOrEqual(24);
      expect(create.height).toBe(52);
    }
  });

  test("the recipient is two lines at 390 and one at 1280; a message sits 4 px under its field", async ({ page }, info) => {
    await open(page);
    await fillForm(page, "12230.01", RECIPIENT);
    const lines = await page.getByTestId("s07-recipient").evaluate((el) => {
      const css = getComputedStyle(el);
      return Math.round((el.scrollHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)) / parseFloat(css.lineHeight));
    });
    expect(lines).toBe(info.project.name === "phone" ? 2 : 1);
    const box = (await page.getByTestId("s07-amount").locator("xpath=..").boundingBox())!;
    const msg = (await page.getByText("More than Vault 0 holds.").boundingBox())!;
    expect(Math.round(msg.y - (box.y + box.height))).toBe(4);
  });
});

test.describe("form rules", () => {
  test("validation words", async ({ page }) => {
    await open(page);
    await page.getByTestId("s07-amount").fill("0");
    await expect(page.getByText("Enter an amount above 0.")).toBeVisible();
    await page.getByTestId("s07-amount").fill("12230.01");
    await expect(page.getByText("More than Vault 0 holds.")).toBeVisible();
    await page.getByTestId("s07-recipient").fill("7xKXtg2CW87d97");
    await expect(page.getByText("That is not a Solana address.")).toBeVisible();
    await expect(page.getByTestId("s07-create")).toBeDisabled();
  });

  test("quick amounts, and Max on SOL keeps the rent reserve and says so", async ({ page }) => {
    await open(page);
    await page.getByTestId("s07-quick-50").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("6115");
    await page.getByTestId("s07-asset").locator("button").click();
    await page.getByRole("option", { name: /SOL/ }).click();
    await page.getByTestId("s07-quick-max").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("6.99910912");
    await expect(page.getByTestId("s07-preview-after")).toContainText(nbsp("Keeps 0.00089088 SOL for rent"));
  });

  test("a recipient outside the address book and the squadron is new; a member keeps their label under the full address", async ({ page }) => {
    await open(page);
    await page.getByTestId("s07-recipient").fill(RECIPIENT);
    await expect(page.getByTestId("s07-new")).toHaveText("New recipient");
    await page.getByTestId("s07-recipient").fill("4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf");
    await expect(page.getByTestId("s07-label")).toHaveText("Controller");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf");
    await expect(page.getByTestId("s07-new")).toHaveCount(0);
  });

  test("an unsimulated preview cannot be created, and simulates again on request", async ({ page }) => {
    await open(page);
    await page.waitForFunction(() => ((window as unknown as { __opensquadronBanks?: Map<string, unknown> }).__opensquadronBanks?.size ?? 0) > 0);
    await page.evaluate(() => { for (const b of (window as unknown as { __opensquadronBanks: Map<string, { rpc: { simulate: unknown } }> }).__opensquadronBanks.values()) b.rpc.simulate = async () => { throw new Error("down"); }; });
    await fillForm(page, "25");
    await expect(page.getByTestId("s07-sim-tag")).toHaveText("Not simulated");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await expect(page.getByTestId("s07-simulate-again")).toBeVisible();
  });
});

test.describe("states", () => {
  test("loading keeps the final layout, error offers a retry, empty says what to do", async ({ page }) => {
    await open(page, { case: "loading", wallet: false });
    await expect(page.getByTestId("s07")).toHaveAttribute("data-state", "loading");
    await expect(page.locator(".s07-row")).toHaveCount(5);
    await page.goto(`${PAGE}?case=error`);
    await expect(page.getByTestId("s07-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("s07-retry")).toHaveText("Try again");
    await page.goto(`${PAGE}?case=empty`);
    await expect(page.getByTestId("s07-empty")).toBeVisible();
  });

  test("stale prices read old; watching only offers no create", async ({ page }) => {
    await open(page, { case: "stale", wallet: false });
    await expect(page.getByTestId("s07-price")).toContainText("old");
    await page.addInitScript(() => localStorage.setItem("opensquadron.watch.v1", "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf"));
    await page.reload();
    await expect(page.getByTestId("s07-stop")).toContainText("Watching only.");
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
  });
});

/** The proposal's vault message, built independently of the screen from the entered values. */
function expectedHash(multisig: string, vault: string, asset: "usdc" | "sol", amount: bigint): string {
  const vaultKey = new PublicKey(vault);
  const recipient = new PublicKey(RECIPIENT);
  const instructions: TransactionInstruction[] = [];
  if (asset === "sol") instructions.push(SystemProgram.transfer({ fromPubkey: vaultKey, toPubkey: recipient, lamports: amount }));
  else {
    const mint = new PublicKey(USDC);
    const source = getAssociatedTokenAddressSync(mint, vaultKey, true);
    const dest = getAssociatedTokenAddressSync(mint, recipient, true);
    instructions.push(new TransactionInstruction({
      programId: new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), data: Buffer.from([1]),
      keys: [{ pubkey: vaultKey, isSigner: true, isWritable: true }, { pubkey: dest, isSigner: false, isWritable: true }, { pubkey: recipient, isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), isSigner: false, isWritable: false }],
    }));
    instructions.push(createTransferCheckedInstruction(source, mint, dest, vaultKey, amount, 6));
  }
  const message = new TransactionMessage({ payerKey: vaultKey, recentBlockhash: PublicKey.default.toBase58(), instructions });
  void multisig;
  return sha256Hex(Uint8Array.from(squads.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: [], vaultPda: vaultKey })));
}

async function created(page: Page): Promise<{ txB64: string; multisig: string; vault: string }> {
  return page.evaluate(() => {
    const banks = (window as unknown as { __opensquadronBanks: Map<string, { sent: string[]; multisig: string; vault: string }> }).__opensquadronBanks;
    const bank = [...banks.values()][0]!;
    return { txB64: bank.sent[0]!, multisig: bank.multisig, vault: bank.vault };
  });
}

function checkSent(sent: { txB64: string; multisig: string; vault: string }, action: SignIntent["action"], hash: string) {
  const tx = VersionedTransaction.deserialize(Buffer.from(sent.txB64, "base64"));
  const ix = TransactionMessage.decompile(tx.message).instructions;
  // The declared limits are read back from the compute budget instructions the transaction carries.
  const budget = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2);
  const heap = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 1);
  const names = ["vault_transaction_create", "proposal_create", ...(action === "vault.createAndApprove" ? ["proposal_approve"] : [])];
  const prepared = { txB64: sent.txB64, purpose: "proposal.create" as const, multisig: sent.multisig, transactionIndex: "1", feePayer: TREASURER, requiredSigners: [TREASURER],
    squadsInstructions: names, preludePrograms: [], computeUnitLimit: budget ? budget.data.readUInt32LE(1) : 0, ...(heap ? { heapBytes: heap.data.readUInt32LE(1) } : {}), lastValidBlockHeight: 1 };
  const result = verifyPrepared(prepared, TREASURER, { action, multisig: sent.multisig, vaultIndex: 0, transactionIndex: "1", payloadHash: hash });
  expect(result.ok, result.ok ? "" : result.refusal.message).toBe(true);
  if (!result.ok) throw new Error("unreachable");
  const inner = result.tx.squads[0]!.innerMessage!;
  return decodeStoredMessage(encodeVaultMessage(inner), { encoding: "compact" });
}

test.describe("creating", () => {
  test("USDC to a new recipient: hold, toast, and the built proposal decodes to the entered transfer", async ({ page }) => {
    await open(page);
    await fillForm(page, "25");
    await expect(page.getByTestId("s07-sim-tag")).toHaveText("Simulated as vault");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-sign")).toContainText("Send 25.00 USDC to 7xKX");
    // A tap is not a signature: nothing is sent until the hold completes.
    await page.getByTestId("s07-hold").click({ trial: false }).catch(() => undefined);
    expect(await page.evaluate(() => [...(window as unknown as { __opensquadronBanks: Map<string, { sent: string[] }> }).__opensquadronBanks.values()][0]!.sent.length)).toBe(0);
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    await expect(page).toHaveURL(/\/proposals\/1$/);

    const sent = await created(page);
    const { actions, flags } = checkSent(sent, "vault.create", expectedHash(sent.multisig, sent.vault, "usdc", 25_000_000n));
    expect(flags).toEqual([]);
    const source = getAssociatedTokenAddressSync(new PublicKey(USDC), new PublicKey(sent.vault), true).toBase58();
    const dest = getAssociatedTokenAddressSync(new PublicKey(USDC), new PublicKey(RECIPIENT), true).toBase58();
    expect(actions.find((a) => a.kind === "transfer")).toEqual({ kind: "transfer", asset: { mint: USDC, decimals: 6 }, from: source, to: dest, amount: "25" });
  });

  test("SOL with create and approve", async ({ page }) => {
    await open(page);
    await page.getByTestId("s07-asset").locator("button").click();
    await page.getByRole("option", { name: /SOL/ }).click();
    await expect(page.getByTestId("s07-asset-sheet")).toBeHidden();
    await fillForm(page, "1.5");
    await expect(page.getByTestId("s07-sim-tag")).toHaveText("Simulated as vault");
    await page.getByTestId("s07-create-menu").click();
    await page.getByTestId("s07-create-approve").click();
    await expect(page.getByTestId("s07-hold")).toHaveAccessibleName(/Hold to create and approve/);
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    const sent = await created(page);
    const { actions } = checkSent(sent, "vault.createAndApprove", expectedHash(sent.multisig, sent.vault, "sol", 1_500_000_000n));
    expect(actions).toEqual([{ kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: sent.vault, to: RECIPIENT, amount: "1.5" }]);
  });

  test("releasing the hold early sends nothing", async ({ page }) => {
    await open(page);
    await fillForm(page, "25");
    await expect(page.getByTestId("s07-sim-tag")).toHaveText("Simulated as vault");
    await page.getByTestId("s07-create").click();
    await page.getByTestId("s07-hold").waitFor();
    await hold(page, "s07-hold");
    await page.waitForTimeout(400);
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => [...(window as unknown as { __opensquadronBanks: Map<string, { sent: string[] }> }).__opensquadronBanks.values()][0]!.sent.length)).toBe(0);
    await expect(page.getByTestId("s07-hold")).toHaveAttribute("data-phase", "idle");
  });
});
