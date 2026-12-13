/**
 * S07 Send on the fixture data. The numbers are the targets of docs/design/screens/cut1/S07-send.md;
 * the last tests create a proposal through the screen and decode what was sent.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as squads from "@sqds/multisig";
import { decodeStoredMessage } from "@opensquadron/decode";
import { encodeVaultMessage, sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { SignIntent } from "@opensquadron/contracts";
import { draftPath } from "@opensquadron/contracts/agentic";
import { ACCOUNT_CREATE_KEY, MULTISIG, READ_AT, RECIPIENT, TREASURER } from "./constants.ts";
import type { WalletControl } from "./fakeWallet.ts";
import type { Bank } from "../dev/bank.ts";
import { walletInit } from "./fakeWallet.ts";
import { changeBeforeRelease, installTransferWallet, verifiedPayer } from "./signingWallet.ts";
import { ADDRESS_BOOK_KEY as LEGACY, scopedKey } from "../../addressbook/book.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PAGE = "/src/features/send/check/harness.html";
const nbsp = (s: string) => s.replace(/ /g, " ");

test.beforeEach(async ({ page }) => {
  await page.route((url) => !["localhost", "127.0.0.1"].includes(url.hostname), (route) => route.abort());
});

async function open(page: Page, o: { case?: string; wallet?: boolean; query?: string } = {}) {
  if (o.wallet !== false && o.case?.startsWith("account-")) await page.addInitScript(walletInit, { address: TREASURER, refuse: true });
  else if (o.wallet !== false) await installTransferWallet(page);
  await page.clock.setFixedTime(READ_AT + 4_000);
  await page.goto(`${PAGE}?case=${o.case ?? "default"}&${o.query ?? ""}`);
  await page.getByTestId("s07").waitFor();
  if (o.wallet !== false) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
}

async function oneWrongProvider(page: Page, skip = 0) {
  await page.evaluate((skip) => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (url, init) => {
      if (String(url) === "https://test-vault-b.invalid" && init?.method === "POST") {
        const request = JSON.parse(String(init.body));
        if (request.method === "getGenesisHash" && skip-- === 0) {
          window.fetch = fetch;
          return Response.json({ jsonrpc: "2.0", id: request.id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
        }
      }
      return fetch(url, init);
    };
  }, skip);
}

async function fillForm(page: Page, amount: string, recipient = RECIPIENT) {
  await page.getByTestId("s07-amount").fill(amount);
  await page.getByTestId("s07-recipient").fill(recipient);
}

async function hold(page: Page, testId: string) {
  const btn = page.getByTestId(testId);
  await expect(btn).toBeEnabled();
  await btn.scrollIntoViewIfNeeded();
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
    await expect(page.getByTestId("s07-new")).toHaveText("Check recipient");
    await page.getByTestId("s07-recipient").fill("4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf");
    await expect(page.getByTestId("s07-label")).toHaveText("Controller");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf");
    await expect(page.getByTestId("s07-new")).toHaveCount(0);
  });

  for (const mode of ["recently-paid", "unconfirmed-recipient"]) {
    test("recipient check reads a recent window and respects evidence in " + mode, async ({ page }) => {
      await open(page, { case: mode });
      await page.getByTestId("s07-recipient").fill(RECIPIENT);
      await expect(page.locator("html")).toHaveAttribute("data-recipient-read", "recent");
      if (mode === "recently-paid") await expect(page.getByTestId("s07-new")).toHaveCount(0);
      else await expect(page.getByTestId("s07-new")).toHaveText("Check recipient");
    });
  }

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

  for (const [scenario, source, limit] of [["default", "Pyth", 60_000], ["keyed-age", "CoinMarketCap", 4_000]] as const) {
    test(`the ${source} estimate expires without changing the transfer amount`, async ({ page }) => {
      await open(page, { case: scenario, wallet: false, query: "vault=0&mint=SOL" });
      const amount = page.getByTestId("s07-amount");
      const estimate = page.getByTestId("s07-estimate");
      await expect(estimate).toHaveCount(0);
      await amount.fill("0.000000001");
      await expect(estimate).toHaveText("<$0.01");
      await amount.fill("0.5");
      await page.clock.setFixedTime(READ_AT + limit);
      await expect(estimate).toHaveText("≈ $69.10");
      await expect(page.getByTestId("s07-price")).toContainText(source);
      await page.clock.setFixedTime(READ_AT + limit + 1);
      await expect(page.getByTestId("s07-price")).toContainText("old");
      await expect(estimate).toHaveCount(0);
      await expect(amount).toHaveValue("0.5");
    });
  }

  test("a bad clock or a zero price never becomes a dollar estimate", async ({ page }) => {
    await open(page, { case: "future-price", wallet: false });
    await page.getByTestId("s07-amount").fill("1");
    await expect(page.getByTestId("s07-price")).toContainText("time invalid");
    await expect(page.getByTestId("s07-estimate")).toHaveCount(0);
    await page.goto(`${PAGE}?case=invalid-price`);
    await page.getByTestId("s07-amount").fill("1");
    await expect(page.locator(".s07-usd")).toHaveText("USD price unavailable");
    await expect(page.getByTestId("s07-estimate")).toHaveCount(0);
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

async function created(page: Page) {
  const sent = await page.evaluate(() => {
    const banks = (window as unknown as { __opensquadronBanks: Map<string, { sent: string[]; multisig: string; vault: string }> }).__opensquadronBanks;
    const bank = [...banks.values()][0]!;
    return { txB64: bank.sent[0]!, multisig: bank.multisig, vault: bank.vault };
  });
  return { ...sent, payer: await verifiedPayer(page, sent.txB64) };
}

function checkSent(sent: Awaited<ReturnType<typeof created>>, action: SignIntent["action"], hash: string, vaultIndex = 0) {
  const tx = VersionedTransaction.deserialize(Buffer.from(sent.txB64, "base64"));
  const ix = TransactionMessage.decompile(tx.message).instructions;
  // The declared limits are read back from the compute budget instructions the transaction carries.
  const budget = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2);
  const heap = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 1);
  const names = ["vault_transaction_create", "proposal_create", ...(action === "vault.createAndApprove" ? ["proposal_approve"] : [])];
  // The wire has passed independent Ed25519 verification. Decode the original unsigned proposal too.
  tx.signatures[0]!.fill(0);
  const prepared = { txB64: Buffer.from(tx.serialize()).toString("base64"), purpose: "proposal.create" as const, multisig: sent.multisig, transactionIndex: "1", feePayer: sent.payer, requiredSigners: [sent.payer],
    squadsInstructions: names, preludePrograms: [], computeUnitLimit: budget ? budget.data.readUInt32LE(1) : 0, ...(heap ? { heapBytes: heap.data.readUInt32LE(1) } : {}), lastValidBlockHeight: 1 };
  const result = verifyPrepared(prepared, sent.payer, { action, multisig: sent.multisig, vaultIndex, transactionIndex: "1", payloadHash: hash });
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
    await expect(page.getByTestId("s07-review-recipient")).toContainText(RECIPIENT);
    await expect(page.getByTestId("s07-review-mint")).toHaveText(USDC);
    await expect(page.getByTestId("s07-review-fee")).toContainText("0.000005 SOL");
    await expect(page.getByTestId("s07-sign")).toContainText("0.00203928 SOL");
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

interface FixtureWindow extends Window {
  __sendWallet: WalletControl;
  __opensquadronBanks: Map<string, Bank>;
}
async function counts(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as FixtureWindow;
    return { requests: w.__sendWallet.calls, submitted: [...w.__opensquadronBanks.values()][0]!.sent.length };
  });
}

/** CSS and font measurements at both viewport widths, including intrinsic text and button contrast. */
async function readablePayments(page: Page, selectors: string[]) {
  const layout = await page.evaluate((selectors) => {
    const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    c.canvas.width = c.canvas.height = 1;
    const luminance = () => {
      const values = c.getImageData(0, 0, 1, 1).data;
      const channel = (i: number) => {
        const n = values[i]! / 255;
        return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      };
      return channel(0) * 0.2126 + channel(1) * 0.7152 + channel(2) * 0.0722;
    };
    const inspected = selectors.flatMap(selector => {
      const elements = Array.from(document.querySelectorAll<HTMLElement>(selector));
      if (elements.length === 0) throw new Error(`Missing payment detail ${selector}`);
      return elements.map(el => {
        const parents: Element[] = [];
        for (let node: Element | null = el; node; node = node.parentElement) parents.unshift(node);
        c.clearRect(0, 0, 1, 1);
        for (const ancestor of parents) {
          c.fillStyle = getComputedStyle(ancestor).backgroundColor;
          c.fillRect(0, 0, 1, 1);
        }
        const bg = luminance();
        c.fillStyle = getComputedStyle(el).color;
        c.fillRect(0, 0, 1, 1);
        const fg = luminance();
        const rect = el.getBoundingClientRect();
        return {
          selector,
          ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
          fits: rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1,
          height: el.tagName === "BUTTON" ? rect.height : null,
        };
      });
    });
    return { inspected, spills: document.documentElement.scrollWidth > innerWidth };
  }, selectors);
  expect(layout.spills).toBe(false);
  expect(layout.inspected.filter(r => !r.fits || r.ratio < 4.5 || (r.height !== null && r.height < tokens.layout.touchTargetIos))).toEqual([]);
}

function expectedPayments(vault: string, lines: { recipient: string; raw: bigint }[], asset: "sol" | "usdc") {
  const vaultKey = new PublicKey(vault);
  const mint = new PublicKey(USDC);
  const source = getAssociatedTokenAddressSync(mint, vaultKey, true);
  const instructions = lines.flatMap(line => {
    const owner = new PublicKey(line.recipient);
    if (asset === "sol") return [SystemProgram.transfer({ fromPubkey: vaultKey, toPubkey: owner, lamports: line.raw })];
    const dest = getAssociatedTokenAddressSync(mint, owner, true);
    return [
      createAssociatedTokenAccountIdempotentInstruction(vaultKey, dest, owner, mint),
      createTransferCheckedInstruction(source, mint, dest, vaultKey, line.raw, 6),
    ];
  });
  const message = new TransactionMessage({ payerKey: vaultKey, recentBlockhash: PublicKey.default.toBase58(), instructions });
  return sha256Hex(Uint8Array.from(squads.utils.transactionMessageToMultisigTransactionMessageBytes({
    message, addressLookupTableAccounts: [], vaultPda: vaultKey,
  })));
}

const second = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
async function twoPayments(page: Page) {
  await open(page);
  await fillForm(page, "100");
  await page.getByTestId("s07-add").click();
  await expect(page.getByTestId("s07-recipient-2")).toBeFocused();
  await expect(page.getByTestId("s07-create")).toBeDisabled();
  await page.getByTestId("s07-recipient-2").fill(second);
  await page.getByTestId("s07-amount-2").fill("0.000001");
  await expect(page.getByTestId("s07-create")).toBeEnabled();
}

test.describe("several recipients", () => {
  test("duplicate and invalid recipients, per-line precision, remaining balance, removal and the cap fail safely", async ({ page }) => {
    await twoPayments(page);
    const create = page.getByTestId("s07-create");
    const owner = page.getByTestId("s07-recipient-2");
    const amount = page.getByTestId("s07-amount-2");
    await owner.fill(RECIPIENT);
    await expect(page.getByText(/this recipient appears more than once/i)).toHaveCount(2);
    await expect(create).toBeDisabled();
    await owner.fill(MULTISIG);
    await expect(page.getByTestId("s07-recipient-field-2")).toContainText("Choose a different wallet");
    await owner.fill("not a public key");
    await expect(page.getByTestId("s07-recipient-field-2")).toContainText("not a Solana address");
    await owner.fill(second);
    await amount.fill("0.0000001");
    await expect(page.getByTestId("s07-amount-field-2")).toContainText("6 decimal places");
    await expect(create).toBeDisabled();
    await amount.evaluate(el => {
      const data = new DataTransfer();
      data.setData("text", "2\n3");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(amount).toHaveValue("2 3");
    await expect(create).toBeDisabled();
    await amount.fill("12130.000001");
    await expect(page.getByTestId("s07-combined-error")).toContainText("12,230.00 USDC");
    await expect(create).toBeDisabled();
    await page.getByTestId("s07-remaining-2").click();
    await expect(amount).toHaveValue("12130");
    await expect(page.getByTestId("s07-preview-after")).toContainText("0.00 USDC");
    await expect(create).toBeEnabled();
    const memo = page.getByTestId("s07-memo");
    await memo.fill("x".repeat(65));
    await expect(memo).toHaveValue("x".repeat(65));
    await expect(page.getByText("Keep the memo within 64 characters.")).toBeVisible();
    await expect(create).toBeDisabled();
    await memo.fill("Two\nlines");
    await expect(create).toBeDisabled();
    await memo.fill("Both transfers");
    await page.getByTestId("s07-add").click();
    await page.getByTestId("s07-add").click();
    await expect(page.getByTestId("s07-limit")).toContainText("4 recipients");
    await expect(page.getByTestId("s07-add")).toHaveCount(0);
    await expect(page.getByTestId("s07-recipient-4")).toBeFocused();
    await expect(create).toBeDisabled();
    for (const key of ["s07-remove-4", "s07-remove-3", "s07-remove"]) await page.getByTestId(key).click();
    await expect(page.getByTestId("s07-recipient")).toBeFocused();
    await expect(page.getByTestId("s07-recipient")).toHaveValue(second);
    await expect(page.getByTestId("s07-amount")).toHaveValue("12130");
    await expect(create).toBeEnabled();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("a scoped contact in row two cannot silently redirect a review", async ({ page }) => {
    const payer = await installTransferWallet(page);
    const active = scopedKey("mainnet-beta", { mode: "wallet", key: payer });
    await page.addInitScript(({ active, second }) => localStorage.setItem(active,
      JSON.stringify([{ label: "Team partner", address: second }])), { active, second });
    await open(page);
    await fillForm(page, "1");
    await page.getByTestId("s07-add").click();
    await page.getByRole("button", { name: /Team partner/ }).click();
    await expect(page.getByTestId("s07-recipient-2")).toHaveValue(second);
    await page.getByTestId("s07-amount-2").fill("2");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-review-recipient").nth(1)).toContainText("Team partner");
    await page.evaluate(({ key, address }) => {
      const newValue = JSON.stringify([{ label: "Team partner", address }]);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    }, { key: active, address: TREASURER });
    await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s07-recipient-2")).toHaveValue("");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("cancelling a hold and changing a line requires a new review, including an equivalent decimal edit", async ({ page }) => {
    await twoPayments(page);
    await page.getByTestId("s07-create").click();
    await hold(page, "s07-hold");
    await page.mouse.up();
    await expect(page.getByTestId("s07-hold")).toHaveAttribute("data-phase", "idle");
    await page.getByTestId("s07-amount").evaluate(el => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, "100.0");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByTestId("s07-amount-2").fill("3.25");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-review-total")).toHaveText("103.25 USDC");
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  for (const change of ["recipient", "chain", "amount"] as const) {
    test(`a changed second ${change === "chain" ? "provider network" : change} during a wallet prompt discards even a valid signature`, async ({ page }) => {
      await twoPayments(page);
      await page.getByTestId("s07-create").click();
      await page.evaluate(() => { (window as unknown as FixtureWindow).__sendWallet.next = "delay"; });
      await hold(page, "s07-hold");
      await expect(page.getByTestId("s07-sign-wallet")).toBeVisible();
      await page.mouse.up();
      if (change === "amount") {
        await page.getByTestId("s07-amount-2").evaluate(el => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, "30.01");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
      } else if (change === "chain") {
        await page.evaluate(() => {
          const prior = window.fetch;
          window.fetch = async (input, init) => String(input) === "https://test-vault-b.invalid"
            ? Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" })
            : prior(input, init);
        });
      }
      if (change === "recipient") await changeBeforeRelease(page, "recipient account", second);
      else await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.release?.());
      await page.waitForFunction(() => (window as unknown as { __walletSigned?: number }).__walletSigned === 1);
      await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
      await expect(page.getByTestId("s07-hold")).toHaveCount(0);
      expect(await counts(page)).toEqual({ requests: 1, submitted: 0 });
    });
  }

  test("a pending payment list can only check the same signature and blocks a second proposal", async ({ page }) => {
    await twoPayments(page);
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await page.evaluate(() => {
      const bank = [...(window as unknown as FixtureWindow).__opensquadronBanks.values()][0]!;
      const confirm = bank.rpc.confirm;
      bank.rpc.confirm = async () => {
        bank.rpc.confirm = confirm;
        throw new Error("Checking the same signature.");
      };
    });
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-sign-failed")).toContainText("Confirmation pending");
    await page.mouse.up();
    await page.keyboard.press("Escape");
    for (const id of ["s07-add", "s07-remove-2", "s07-recipient-2", "s07-amount-2", "s07-create"]) {
      await expect(page.getByTestId(id)).toBeDisabled();
    }
    await page.getByTestId("s07-resume").click();
    await expect(page.getByTestId("s07-toast")).toBeVisible();
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  });

  test("one reviewed token proposal has two exact credits, two account deposits and one verified signature", async ({ page }) => {
    await twoPayments(page);
    const total = page.getByTestId("s07-preview-gets");
    await expect(total).toContainText("100.000001 USDC");
    await expect(page.getByTestId("s07-preview-after")).toContainText("12,129.999999 USDC");
    await expect(page.getByTestId("s07-preview-account-rent")).toContainText("0.00407856 SOL");
    await page.evaluate(() => document.fonts.ready);
    const fields = [".s07-add", ".s07-inline", ".s07-payment textarea", ".s07-payment input", ".s07-count", ".s07-receives dd"];
    await readablePayments(page, fields);
    await page.emulateMedia({ colorScheme: "dark" });
    await readablePayments(page, fields);
    await page.getByTestId("s07-create").click();
    const holdButton = page.getByTestId("s07-hold");
    await expect(holdButton).toHaveAccessibleName(/100\.000001\sUSDC to 2 recipients/);
    await expect(page.getByTestId("s07-review-total")).toHaveText("100.000001 USDC");
    await expect(page.getByTestId("s07-review-rent")).toHaveText("0.00407856 SOL");
    await expect(page.getByTestId("s07-review-deposit")).toContainText("0.0037 SOL");
    const payees = page.getByTestId("s07-review-recipient");
    await expect(payees).toHaveCount(2);
    for (const [i, owner] of [RECIPIENT, second].entries()) {
      await expect(payees.nth(i)).toContainText(owner);
      await expect(payees.nth(i)).toContainText(getAssociatedTokenAddressSync(new PublicKey(USDC), new PublicKey(owner), true).toBase58());
      await expect(payees.nth(i)).toContainText("0.00203928 SOL rent");
    }
    const sheet = [".s07-payee bdi", ".s07-payee-title strong", ".s07-payee span", ".s07-kv dt", ".s07-kv dd"];
    await readablePayments(page, sheet);
    await page.emulateMedia({ colorScheme: "light" });
    await readablePayments(page, sheet);
    await holdButton.click();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
    await holdButton.focus();
    await page.keyboard.down("Space");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.keyboard.up("Space");
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
    const sent = await created(page);
    const decoded = checkSent(sent, "vault.create", expectedPayments(sent.vault, [
      { recipient: RECIPIENT, raw: 100_000_000n }, { recipient: second, raw: 1n },
    ], "usdc"));
    expect(decoded.flags).toEqual([]);
    expect(decoded.actions.map(a => a.kind)).toEqual(["token.account.create", "transfer", "token.account.create", "transfer"]);
    expect(decoded.actions.flatMap(a => a.kind === "transfer" ? [a.amount] : [])).toEqual(["100", "0.000001"]);
  });

  test("changing the asset clears every amount, keeps owners and creates and approves once", async ({ page }) => {
    await twoPayments(page);
    await page.getByTestId("s07-asset").locator("button").click();
    await page.getByRole("option", { name: /SOL/ }).click();
    await expect(page.getByTestId("s07-asset-sheet")).toBeHidden();
    await expect(page.getByTestId("s07-amount")).toHaveValue("");
    await expect(page.getByTestId("s07-amount-2")).toHaveValue("");
    await expect(page.getByTestId("s07-recipient-2")).toHaveValue(second);
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await page.getByTestId("s07-amount").fill("0.100000001");
    await page.getByTestId("s07-amount-2").fill("2.001");
    await expect(page.getByTestId("s07-preview-gets")).toContainText("2.101000001 SOL");
    await page.getByTestId("s07-create-menu").click();
    await page.getByTestId("s07-create-approve").click();
    await expect(page.getByTestId("s07-review-total")).toHaveText("2.101000001 SOL");
    await expect(page.getByTestId("s07-sign")).toContainText("casts your approval");
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-toast")).toBeVisible({ timeout: 10_000 });
    await page.mouse.up();
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
    const sent = await created(page);
    const decoded = checkSent(sent, "vault.createAndApprove", expectedPayments(sent.vault, [
      { recipient: RECIPIENT, raw: 100_000_001n }, { recipient: second, raw: 2_001_000_000n },
    ], "sol"));
    expect(decoded.actions.map(a => a.kind === "transfer" && [a.to, a.amount])).toEqual([[RECIPIENT, "0.100000001"], [second, "2.001"]]);
  });
});

async function review(page: Page) {
  await fillForm(page, "25.000001");
  await expect(page.getByTestId("s07-create")).toBeEnabled();
  await page.getByTestId("s07-create").click();
  await expect(page.getByTestId("s07-hold")).toBeEnabled();
}

test.describe("assistant transfer drafts", () => {
  const fields = { multisig: MULTISIG, vaultIndex: 1, mint: USDC, to: RECIPIENT, amount: "25.000001", memo: "Café  payroll 🌿" };
  const now = READ_AT + 4_000;
  const draft = (overrides: Partial<typeof fields> = {}, expiry = now + 180_000) => {
    const path = draftPath(MULTISIG, { tool: "draft_transfer", args: { ...fields, ...overrides } });
    return "#" + path.split("#")[1] + "&expiresAt=" + expiry;
  };
  const url = (fragment: string, extra = "") => PAGE + "?case=draft" + extra + fragment;

  test("the untouched recording with a non-derived vault cannot be copied", async ({ page }) => {
    await page.clock.setFixedTime(now);
    await page.goto(PAGE + draft());
    const preview = page.getByTestId("s07-draft");
    await expect(preview.getByRole("alert")).toContainText("Vault 1 does not match the address derived from this squadron");
    await expect(page.getByTestId("s07-use-draft")).toBeDisabled();
    await expect(page.getByTestId("s07-amount")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("an explicit copy opens an editable form, then ordinary review and the full hold", async ({ page }, info) => {
    await installTransferWallet(page);
    await page.clock.setFixedTime(now);
    await page.goto(url(draft()));
    const preview = page.getByTestId("s07-draft");
    const use = page.getByTestId("s07-use-draft");
    await expect(use).toBeEnabled();
    const [vaultKey] = squads.getVaultPda({ multisigPda: new PublicKey(MULTISIG), index: 1 });
    for (const term of ["Vault 1", vaultKey.toBase58(), MULTISIG, "25.000001 USDC", USDC, RECIPIENT, fields.memo]) {
      expect(await preview.textContent()).toContain(term);
    }
    await expect(page.getByTestId("s07-amount")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    expect(await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.calls)).toBe(0);
    await page.evaluate(() => document.fonts.ready);
    await preview.screenshot({ path: info.outputPath("draft-preview.png"), animations: "disabled" });
    await use.click();
    await expect(page).toHaveURL(new RegExp("/s/" + MULTISIG + "/send$"));
    await expect(page.getByTestId("s07-draft-copied")).toContainText("assistant draft");
    await expect(page.getByTestId("s07-vault")).toContainText("Vault 1");
    await expect(page.getByTestId("s07-asset")).toContainText("USDC");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-amount")).toHaveValue("25.000001");
    await expect(page.getByTestId("s07-memo")).toHaveValue(fields.memo);
    const retained = await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]));
    for (const value of [fields.memo, fields.amount, draft().slice(3, 55)]) expect(retained).not.toContain(value);
    await page.getByTestId("s07-amount").fill("25.000002");
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    const create = page.getByTestId("s07-create");
    await expect(create).toBeEnabled();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
    await create.click();
    const sheet = page.getByTestId("s07-sign");
    await expect(sheet).toContainText("Vault 1");
    await expect(sheet).toContainText("25.000002");
    expect(await sheet.textContent()).toContain(fields.memo);
    const hold = page.getByTestId("s07-hold");
    await expect(hold).toBeEnabled();
    await hold.click();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
    await hold.focus();
    await page.keyboard.down("Space");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.keyboard.up("Space");
    const sent = await created(page);
    const { actions } = checkSent(sent, "vault.create", expectedHash(sent.multisig, sent.vault, "usdc", 25_000_002n), 1);
    expect(actions.find(a => a.kind === "transfer")?.amount).toBe("25.000002");
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  });

  test("a changed or expired suggestion cannot reapply and a new transfer starts empty", async ({ page }) => {
    await page.clock.setFixedTime(now);
    const expiring = draft({}, now + 3_000);
    await page.goto(url(expiring));
    await expect(page.getByTestId("s07-use-draft")).toBeEnabled();
    await page.clock.setFixedTime(now + 3_000);
    await expect(page.getByTestId("s07-draft-stop")).toContainText("expired");
    await page.getByTestId("s07-fresh").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await expect(page.getByTestId("s07-memo")).toHaveValue("");
    await page.goto(url(draft()));
    await expect(page.getByTestId("s07-use-draft")).toBeEnabled();
    await page.evaluate(hash => { window.location.hash = hash; }, draft({ amount: "2" }));
    await expect(page.getByTestId("s07-draft-stop")).toContainText("changed");
    await page.evaluate(hash => { window.location.hash = hash; }, draft());
    await expect(page.getByTestId("s07-use-draft")).toHaveCount(0);
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
  });

  test("recheck the browser URL on copy and keep a fresh form independent of the draft", async ({ page }) => {
    await page.clock.setFixedTime(now);
    await page.goto(url(draft()));
    const use = page.getByTestId("s07-use-draft");
    await expect(use).toBeEnabled();
    await page.evaluate(hash => history.replaceState(null, "", hash), draft({ amount: "8.40" }));
    await use.click();
    await expect(page.getByTestId("s07-draft-stop")).toContainText("changed");
    await page.goto(url(draft({ mint: "SOL", vaultIndex: 0, amount: "0.000000001" })));
    await use.click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("0.000000001");
    await expect(page.getByTestId("s07-asset")).toContainText("SOL");
    await page.getByTestId("s07-fresh").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await expect(page.getByTestId("s07-memo")).toHaveValue("");
    await expect(page.getByTestId("s07-draft-copied")).toHaveCount(0);
  });

  test("wrong squadron, extra fields, repeated terms and unrepresentable memos never copy", async ({ page }) => {
    await page.clock.setFixedTime(now);
    for (const href of [url(draft({ multisig: TREASURER })), url(draft() + "&expiresAt=" + (now + 1)),
      url(draft(), "&vault=1"), url(draft({ memo: "x".repeat(65) })), url(draft({ memo: " trim" }))]) {
      await page.goto(href);
      await expect(page.getByTestId("s07-draft-stop")).toBeVisible();
      await expect(page.getByTestId("s07-use-draft")).toHaveCount(0);
      await expect(page.getByTestId("s07-amount")).toHaveCount(0);
    }
  });

  test("unavailable vault, mint, precision and reserve stay blocked without substitution", async ({ page }) => {
    await page.clock.setFixedTime(now);
    for (const [overrides, text] of [
      [{ vaultIndex: 253 }, "Vault 253"], [{ mint: TREASURER }, "unavailable"],
      [{ amount: "0.0000001" }, "precision"], [{ mint: "SOL", amount: "0.1" }, "rent"],
    ] as const) {
      await page.goto(url(draft(overrides)));
      await expect(page.getByTestId("s07-draft").getByRole("alert")).toContainText(text);
      await expect(page.getByTestId("s07-use-draft")).toBeDisabled();
      await expect(page.getByTestId("s07-create")).toHaveCount(0);
    }
  });
});

test.describe("review and recovery", () => {
  test("rejects malformed pasted payments and preserves an indivisible token without borrowing its symbol", async ({ page }) => {
    await open(page, { case: "whole" });
    await expect(page.getByTestId("s07-asset")).not.toContainText("USDC");
    await expect(page.getByTestId("s07-identity")).toContainText("Unverified token");
    await expect(page.getByTestId("s07-identity")).toContainText("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
    await fillForm(page, "1.5");
    await expect(page.getByTestId("s07-amount")).toHaveValue("1.5");
    await expect(page.getByText(/only allows whole amounts/)).toBeVisible();
    for (const text of ["1,000", "1.2.3", "1e3", "-1"]) {
      await page.getByTestId("s07-amount").fill(text);
      await expect(page.getByTestId("s07-amount")).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByTestId("s07-create")).toBeDisabled();
    }
    await page.getByTestId("s07-amount").evaluate(el => {
      const data = new DataTransfer();
      data.setData("text", "1\n2");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId("s07-amount")).toHaveValue("1 2");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
  });

  test("selects the requested mint and vault, and never substitutes for a missing token", async ({ page }) => {
    await open(page, { query: "vault=1&mint=SOL", wallet: false });
    await expect(page.getByTestId("s07-missing")).toContainText("Vault 1");
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
    await page.goto(`${PAGE}?vault=0&mint=SOL`);
    await expect(page.getByTestId("s07-asset")).toContainText("SOL");
    await page.goto(`${PAGE}?vault=0&vault=1`);
    await expect(page.getByTestId("s07-invalid-selection")).toBeVisible();
  });

  test("keyboard hold creates the exact transfer from Vault 1", async ({ page }) => {
    await open(page, { query: `vault=1&mint=${USDC}&recipient=${RECIPIENT}`, case: "reserve" });
    await expect(page.getByTestId("s07-vault")).toContainText("Vault 1");
    await expect(page.getByTestId("s07-amount-field")).toContainText("3,000.00 USDC");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await page.getByTestId("s07-memo").fill("Payroll");
    await page.getByTestId("s07-amount").fill("25.000001");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await expect(page.getByTestId("s07-sign")).toContainText("Vault 1");
    await expect(page.getByTestId("s07-sign")).toContainText("Payroll");
    await page.getByTestId("s07-hold").focus();
    await page.keyboard.down("Space");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.keyboard.up("Space");
    const sent = await created(page);
    const { actions } = checkSent(sent, "vault.create", expectedHash(sent.multisig, sent.vault, "usdc", 25_000_001n), 1);
    expect(actions.find(a => a.kind === "transfer")?.amount).toBe("25.000001");
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  });

  test("a last-read mismatch after the hold never opens the wallet", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => {
      const bank = [...(window as unknown as FixtureWindow).__opensquadronBanks.values()][0]!;
      const original = bank.rpc.readVerified;
      bank.rpc.readVerified = async (addresses, opts) => {
        const result = await original(addresses, opts);
        if (addresses.includes(bank.multisig)) result.read.match = false;
        return result;
      };
    });
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("Endpoints disagree.");
    await page.mouse.up();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
    await page.getByRole("button", { name: "Return to transfer" }).click();
    await expect(page.getByTestId("s07-stop")).toContainText("Endpoints disagree.");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
  });

  test("an account cycle before hold requires a new review, the same payer can explicitly reopen", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.cycle());
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("changed");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
    await page.getByRole("button", { name: "Return to transfer" }).click();
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  });

  test("an account cycle mid-hold disarms the button before the wallet opens", async ({ page }) => {
    await open(page);
    await review(page);
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-hold")).toHaveAttribute("data-phase", "holding");
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.cycle());
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("changed");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    await page.mouse.up();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("an account cycle during a prompt discards the valid late reply", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => { (window as unknown as FixtureWindow).__sendWallet.next = "delay"; });
    await hold(page, "s07-hold");
    await page.waitForFunction(() => !!(window as unknown as FixtureWindow).__sendWallet.release);
    await page.mouse.up();
    await page.evaluate(() => {
      const wallet = (window as unknown as FixtureWindow).__sendWallet;
      wallet.cycle();
      wallet.release!();
    });
    await page.waitForFunction(() => (window as unknown as FixtureWindow).__sendWallet.responses === 1);
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("changed");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual({ requests: 1, submitted: 0 });
  });

  test("an unchanged account preserves review and cancellation permits a fresh review", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.unchanged());
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("a wallet disconnect before hold invalidates the review", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.disconnect());
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("changed");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("a wallet response after disconnect cannot be broadcast", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => { (window as unknown as FixtureWindow).__sendWallet.next = "delay"; });
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-sign-wallet")).toBeVisible();
    await page.mouse.up();
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.disconnect());
    await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.release?.());
    await page.waitForFunction(() => (window as unknown as { __walletSigned?: number }).__walletSigned === 1);
    expect(await counts(page)).toEqual({ requests: 1, submitted: 0 });
  });

  test("declined, unsigned, corrupt, wrong-key and changed wallet results always need a fresh hold", async ({ page }) => {
    await open(page);
    await review(page);
    for (const [index, next] of (["reject", "unsigned", "corrupt", "wrongSigner", "changed"] as const).entries()) {
      await page.evaluate(mode => { (window as unknown as FixtureWindow).__sendWallet.next = mode; }, next);
      await hold(page, "s07-hold");
      await expect(page.getByTestId("s07-sign-failed")).toContainText(next === "reject" ? "wallet closed" : "wallet signature");
      expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.send.pending.")))).toBe(false);
      await page.mouse.up();
      await page.getByTestId("s07-sign-retry").click();
      await expect(page.getByTestId("s07-hold")).toHaveAttribute("data-phase", "idle");
      expect(await counts(page)).toEqual({ requests: index + 1, submitted: 0 });
    }
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-toast")).toBeVisible();
    await page.mouse.up();
    expect(await counts(page)).toEqual({ requests: 6, submitted: 1 });
    await created(page);
  });

  test("pending confirmation reopens the same payment without a second wallet request or broadcast", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => {
      const bank = [...(window as unknown as FixtureWindow).__opensquadronBanks.values()][0]!;
      const confirm = bank.rpc.confirm;
      bank.rpc.confirm = async () => {
        bank.rpc.confirm = confirm;
        throw new Error("Checking the same signature.");
      };
    });
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-sign-failed")).toContainText("Confirmation pending");
    await page.mouse.up();
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.cycle());
    await oneWrongProvider(page);
    await page.getByTestId("s07-sign-retry").click();
    await expect(page.getByTestId("s07-sign-failed")).toContainText("different network", { timeout: 5_000 });
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s07-resume")).toBeVisible();
    await expect(page.getByTestId("s07-amount")).toBeDisabled();
    await page.getByTestId("s07-resume").click();
    await expect(page.getByTestId("s07-toast")).toBeVisible();
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  });
});

test("provider changes networks during fresh confirmation", async ({ page }) => {
  await open(page);
  await review(page);
  await page.evaluate(() => {
    const bank = [...(window as unknown as FixtureWindow).__opensquadronBanks.values()][0]!;
    const confirm = bank.rpc.confirm;
    bank.rpc.confirm = async (...args) => {
      const status = await confirm(...args);
      const fetch = window.fetch.bind(window);
      window.fetch = async (url, init) => {
        if (String(url) === "https://test-vault-b.invalid" && init?.method === "POST") {
          const request = JSON.parse(String(init.body));
          if (request.method === "getGenesisHash") {
            window.fetch = fetch;
            return Response.json({ jsonrpc: "2.0", id: request.id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
          }
        }
        return fetch(url, init);
      };
      bank.rpc.confirm = confirm;
      return status;
    };
  });
  await hold(page, "s07-hold");
  await expect(page.getByTestId("s07-sign-failed")).toContainText("different network");
  await page.mouse.up();
  expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.send.pending.")))).toBe(true);
  await page.getByTestId("s07-sign-retry").click();
  await expect(page).toHaveURL(/\/proposals\/1$/);
  expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
});

test("reloading a tab with a pending transfer restores only a status check", async ({ page }) => {
  await open(page);
  await review(page);
  await page.evaluate(() => {
    const bank = [...(window as unknown as FixtureWindow).__opensquadronBanks.values()][0]!;
    bank.rpc.confirm = async () => { throw new Error("Waiting for confirmation."); };
  });
  await hold(page, "s07-hold");
  await expect(page.getByTestId("s07-sign-failed")).toContainText("Confirmation pending");
  await page.mouse.up();
  const persisted = await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith("opensquadron.send.pending.v1:"))!;
    return Object.keys(JSON.parse(localStorage.getItem(key)!)).sort();
  });
  expect(persisted).toEqual(["index", "lastValidBlockHeight", "signature"]);
  const sibling = await page.context().newPage();
  try {
    // The second tab inherits the saved wallet name and may auto-connect.
    await installTransferWallet(sibling);
    await open(sibling, { wallet: false });
    await expect(sibling.getByTestId("s07-recovery")).toContainText("proposal #1");
    await expect(sibling.getByTestId("s07-amount")).toBeDisabled();
    await expect(sibling.locator('[data-testid="s07-create"]:enabled')).toHaveCount(0);
    // Keep the saved network, but have one configured provider return another genesis.
    await oneWrongProvider(sibling);
    const recovery = sibling.getByTestId("s07-recovery");
    await recovery.getByRole("button", { name: "Check status" }).click();
    await expect(recovery).toContainText("different network", { timeout: 5_000 });
    await expect(sibling.getByTestId("s07-amount")).toBeDisabled();
    expect(await counts(sibling)).toEqual({ requests: 0, submitted: 0 });
  } finally { await sibling.close(); }
  await page.goto(PAGE);
  await expect(page.getByTestId("s07-recovery")).toContainText("proposal #1");
  await expect(page.getByTestId("s07-amount")).toBeDisabled();
  if (await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().isVisible()) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
  }
  await oneWrongProvider(page, 1);
  const check = page.getByTestId("s07-recovery").getByRole("button", { name: "Check status" });
  await check.click();
  await expect(page.getByTestId("s07-recovery")).toContainText("different network");
  await expect(page.getByTestId("s07-amount")).toBeDisabled();
  expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  await check.click();
  await expect(page).toHaveURL(/\/proposals\/1$/);
  expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
});

test("keyboard menu closes with Escape and switching networks discards the old hold", async ({ page }) => {
  await open(page);
  await fillForm(page, "2");
  const menu = page.getByTestId("s07-create-menu");
  await expect(menu).toBeEnabled();
  await menu.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("s07-create-approve")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await page.getByTestId("s07-create").click();
  await expect(page.getByTestId("s07-hold")).toBeEnabled();
  await page.evaluate(() => {
    const key = "opensquadron.settings.v1";
    localStorage.setItem(key, JSON.stringify({ version: 1, network: "devnet" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  await expect(page.getByTestId("s07-vault")).toContainText("Devnet");
  await expect(page.getByTestId("s07-hold")).toHaveCount(0);
  await expect(page.getByTestId("s07-amount")).toHaveValue("");
  expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
});

test("multiple funded accounts cannot silently resolve to one balance", async ({ page }) => {
  await open(page, { case: "multiple", query: `vault=0&mint=${USDC}` });
  await expect(page.getByTestId("s07-missing")).toContainText("multiple token accounts");
  await expect(page.getByTestId("s07-create")).toHaveCount(0);
  await page.getByRole("button", { name: "Choose an asset" }).click();
  const options = page.getByTestId("s07-asset-sheet").getByRole("option");
  await expect(options).toHaveCount(1);
  await expect(options).toContainText("Native SOL");
  await options.click();
  await expect(page.getByTestId("s07-amount")).toHaveValue("");
  await expect(page.getByTestId("s07-split-accounts")).toBeVisible();
  await expect(page.getByTestId("s07-create")).toBeDisabled();
});

test.describe("associated source", () => {
  const [multisigPda] = squads.getMultisigPda({ createKey: new PublicKey(ACCOUNT_CREATE_KEY) });
  const [vault] = squads.getVaultPda({ multisigPda, index: 0 });
  const source = getAssociatedTokenAddressSync(new PublicKey(USDC), vault, true).toBase58();
  const query = `vault=0&mint=${USDC}`;
  const pinned = `${query}&source=${source}&network=mainnet-beta`;

  test("an unpinned split requires a choice and the picker identifies the account, total and separate funds", async ({ page }) => {
    await open(page, { case: "account-split", query });
    await expect(page.getByTestId("s07-missing")).toContainText("Choose a source in Vault 0");
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
    await page.getByRole("button", { name: "Choose an asset" }).click();
    const pick = page.getByTestId("s07-asset-sheet").getByRole("option").filter({ hasText: "USDC" });
    await expect(pick).toContainText(source);
    await expect(pick).toContainText("12 USDC total in these accounts. 4 USDC in the associated account. 8 USDC held separately.");
    await pick.press("Enter");
    await expect(page.getByTestId("s07-source-breakdown")).toContainText(source);
    await page.getByTestId("s07-quick-max").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("4");
    await fillForm(page, "4.000001");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await page.getByTestId("s07-amount").fill("3");
    await expect(page.getByTestId("s07-create")).toBeEnabled();
    await expect(page.getByTestId("s07-preview-after")).toContainText("Associated account after transfer");
    await expect(page.getByTestId("s07-preview-after").locator("dd")).toHaveText("1.00 USDC");
    await readablePayments(page, ['[data-testid="s07-source-breakdown"] span', '[data-testid="s07-source-breakdown"] bdi']);
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("the selected source caps every payment and the review shows its exact key and balance", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, { case: "account-split", query: pinned });
    await expect(page.getByTestId("s07-balance")).toContainText("4.00 USDC available");
    await fillForm(page, "3");
    await page.getByTestId("s07-add").click();
    await page.getByTestId("s07-recipient-2").fill(second);
    await page.getByTestId("s07-amount-2").fill("1.000001");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await page.getByTestId("s07-amount-2").fill("1");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await expect(page.getByTestId("s07-review-source")).toHaveText(source);
    await expect(page.getByTestId("s07-review-balance")).toHaveText("4.00 USDC");
    await readablePayments(page, ['[data-testid="s07-review-source"]', '[data-testid="s07-review-balance"]']);
    await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.disconnect());
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("changed");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("a network switch retires an account-specific review and its entry link", async ({ page }) => {
    await open(page, { case: "account-split", query: pinned });
    await fillForm(page, "2");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await page.evaluate(() => {
      const key = "opensquadron.settings.v1";
      localStorage.setItem(key, JSON.stringify({ version: 1, network: "devnet" }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    await expect(page.getByTestId("s07-invalid-selection")).toContainText("another network");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("a changed account amount after simulation requires another review", async ({ page }) => {
    await open(page, { case: "account-split", query: pinned });
    await fillForm(page, "2");
    await expect(page.getByTestId("s07-create")).toBeEnabled();
    await page.evaluate(key => {
      const [bank] = (window as unknown as FixtureWindow).__opensquadronBanks.values();
      const data = bank!.read(key)!.data;
      data[64] = data[64]! ^ 1;
    }, source);
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("balance differs");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  for (const [name, reason] of [
    ["separate", "8 USDC held separately"], ["empty", "Use Receive"], ["frozen", "account is frozen"],
    ["unsupported", "doesn’t support"], ["forged", "Couldn’t verify"], ["stale", "selected source account is unavailable"],
  ] as const) test(`${name} holdings keep the selected token unavailable without substituting SOL`, async ({ page }) => {
    await open(page, { case: name === "stale" ? "account-split" : "account-" + name,
      query: name === "stale" ? pinned.replace(source, TREASURER) : query, wallet: false });
    await expect(page.getByTestId("s07-missing")).toContainText(reason);
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
    await expect(page.getByTestId("s07-amount")).toHaveCount(0);
    await expect(page.getByTestId("s07-missing").getByRole("link")).toHaveAttribute("href", /\/assets\?vault=0$/);
  });

  test("duplicate source evidence stops the read before entry", async ({ page }) => {
    await open(page, { case: "account-duplicate", query, wallet: false });
    await expect(page.getByTestId("s07-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
  });
});

test.describe("contact and balance provenance", () => {
  test("Send opens from a saved contact with the source vault, address and scoped name intact", async ({ page }) => {
    const key = scopedKey("mainnet-beta", { mode: "wallet", key: TREASURER });
    await page.addInitScript(walletInit, { address: TREASURER });
    await page.addInitScript(({ key, address }) => {
      localStorage.setItem(key, JSON.stringify([{ label: "Operations", address }]));
    }, { key, address: RECIPIENT });
    await page.goto("/src/features/addressbook/check/harness.html?squadron=1");
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ab-row")).toContainText("Operations");
    await page.getByTestId("ab-vault").selectOption("1");
    await page.getByTestId("ab-send").click();
    await expect(page.getByTestId("s07-vault")).toContainText("Vault 1");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-label")).toHaveText("Operations");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
  });

  test("a linked recipient keeps the selected vault and exact spendable amount through the hold", async ({ page }) => {
    await open(page, { case: "rounding", query: `vault=0&mint=SOL&recipient=${RECIPIENT}` });
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-linked-recipient")).toContainText("Address from a link.");
    await expect(page.getByTestId("s07-balance")).toContainText("0.5158 SOL");
    await expect(page.getByTestId("s07-spendable")).toContainText("0.514859121 SOL");
    await page.getByTestId("s07-amount").fill("0.5158");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await page.getByTestId("s07-quick-max").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("0.514859121");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-review-recipient")).toContainText(RECIPIENT);
    await expect(page.getByTestId("s07-sign")).toContainText("0.514859121 SOL");
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-toast")).toHaveText("Proposal #1 created", { timeout: 10000 });
    await page.mouse.up();
    const sent = await created(page);
    const result = checkSent(sent, "vault.create", expectedHash(sent.multisig, sent.vault, "sol", 514859121n));
    expect(result.actions.find((a) => a.kind === "transfer")?.amount).toBe("0.514859121");
    expect(await counts(page)).toEqual({ requests: 1, submitted: 1 });
  });

  test("dust is visible and cannot be filled by Max when there is no spendable SOL", async ({ page }) => {
    await open(page, { case: "dust", query: "mint=SOL" });
    await expect(page.getByTestId("s07-balance")).toContainText("<0.0001 SOL");
    await expect(page.getByTestId("s07-spendable")).toHaveText("All remaining SOL is reserved for rent.");
    await expect(page.getByTestId("s07-quick-max")).toBeDisabled();
    await fillForm(page, "0.000000001");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await expect(page.getByText("Add SOL to cover rent before sending.")).toBeVisible();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("malformed or repeated destinations show a warning without an editable substitute", async ({ page }) => {
    for (const query of ["recipient=invalid", `recipient=${RECIPIENT}&recipient=${TREASURER}`, `recipient=${RECIPIENT}%0A${TREASURER}`]) {
      await page.goto(`${PAGE}?${query}`);
      await expect(page.getByTestId("s07-invalid-selection")).toContainText("invalid or repeated recipient");
      await expect(page.getByTestId("s07-recipient")).toHaveCount(0);
      await expect(page.getByTestId("s07-create")).toHaveCount(0);
    }
  });

  test("only the wallet's scoped contacts are used and changing a saved selection stops its open review", async ({ page }) => {
    const payer = await installTransferWallet(page);
    const active = scopedKey("mainnet-beta", { mode: "wallet", key: payer });
    const books = [LEGACY, scopedKey("mainnet-beta", { mode: "none" }), scopedKey("devnet", { mode: "wallet", key: payer }),
      scopedKey("mainnet-beta", { mode: "watch", key: payer })];
    await page.addInitScript(({ active, books, address }) => {
      for (const key of books) localStorage.setItem(key, JSON.stringify([{ label: "Different list", address }]));
      localStorage.setItem(active, JSON.stringify([{ label: "Payroll ops", address }]));
    }, { active, books, address: RECIPIENT });
    await open(page);
    await expect(page.getByText("Different list")).toHaveCount(0);
    await page.getByRole("button", { name: /Payroll ops/ }).click();
    await expect(page.getByTestId("s07-label")).toHaveText("Payroll ops");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await page.getByTestId("s07-amount").fill("25");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await page.evaluate(({ key, address }) => {
      const newValue = JSON.stringify([{ label: "Payroll ops", address }]);
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    }, { key: active, address: TREASURER });
    await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await expect(page.getByTestId("s07-recipient-field")).toContainText("saved contact changed");
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("a linked address stays literal while a changed label invalidates its open review", async ({ page }) => {
    const payer = await installTransferWallet(page);
    const key = scopedKey("mainnet-beta", { mode: "wallet", key: payer });
    await page.addInitScript(({ key, address }) => {
      localStorage.setItem(key, JSON.stringify([{ label: "Operations", address }]));
    }, { key, address: RECIPIENT });
    await open(page, { query: `recipient=${RECIPIENT}` });
    await expect(page.getByTestId("s07-label")).toHaveText("Operations");
    await page.getByTestId("s07-amount").fill("25");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await page.evaluate((key) => {
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, key);
    await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-new")).toBeVisible();
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });

  test("unreadable contacts and earlier lists supply no automatic label", async ({ page }) => {
    const payer = await installTransferWallet(page);
    const active = scopedKey("mainnet-beta", { mode: "wallet", key: payer });
    await page.addInitScript(({ active, legacy, address }) => {
      localStorage.setItem(active, "{bad");
      localStorage.setItem(legacy, JSON.stringify([{ label: "Earlier", address }]));
    }, { active, legacy: LEGACY, address: RECIPIENT });
    await open(page, { query: `recipient=${RECIPIENT}` });
    await expect(page.getByTestId("s07-book-error")).toBeVisible();
    await expect(page.getByTestId("s07-label")).toHaveCount(0);
    await expect(page.getByTestId("s07-new")).toBeVisible();
  });

  test("Octokn shows its pinned identity and mint on a dark review", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    const mint = "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ";
    await open(page, { case: "octokn", query: `vault=0&mint=${mint}&recipient=${RECIPIENT}` });
    await expect(page.getByTestId("s07-asset")).toContainText("OTK");
    await expect(page.getByTestId("s07-identity")).toContainText("Octokn · Built-in token list · 9 decimals");
    await expect(page.getByTestId("s07-identity")).toContainText(mint);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByTestId("s07-amount").fill("0.123456789");
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-review-identity")).toContainText("Octokn");
    await expect(page.getByTestId("s07-review-mint")).toHaveText(mint);
    await expect(page.getByTestId("s07-sign")).toContainText("0.123456789 OTK");
    expect(await counts(page)).toEqual({ requests: 0, submitted: 0 });
  });
});

test.describe("after a wallet prompt", () => {
  for (const issue of ["vault balance", "recipient account", "endpoint pair"] as const) {
    test(`a changed ${issue} stops a valid signature before handoff`, async ({ page }) => {
      await open(page);
      await review(page);
      await page.evaluate(() => { (window as unknown as FixtureWindow).__sendWallet.next = "delay"; });
      await hold(page, "s07-hold");
      await expect(page.getByTestId("s07-sign-wallet")).toBeVisible();
      await page.mouse.up();
      await changeBeforeRelease(page, issue, RECIPIENT);
      await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
      if (issue === "endpoint pair") await expect(page.getByTestId("s07-sign-stopped")).toContainText("Endpoints disagree");
      expect(await counts(page)).toEqual({ requests: 1, submitted: 0 });
      expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.send.pending.")))).toBe(false);
    });
  }

  test("a failed recovery write stops the handoff", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith("opensquadron.send.pending.")) throw new DOMException("Full", "QuotaExceededError");
        write.call(this, key, value);
      };
    });
    await hold(page, "s07-hold");
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("recovery receipt");
    await page.mouse.up();
    expect(await counts(page)).toEqual({ requests: 1, submitted: 0 });
  });
});

test("editing the recipient while the wallet is open invalidates its late reply", async ({ page }) => {
  await open(page);
  await review(page);
  await page.evaluate(() => { (window as unknown as FixtureWindow).__sendWallet.next = "delay"; });
  await hold(page, "s07-hold");
  await expect(page.getByTestId("s07-sign-wallet")).toBeVisible();
  await page.mouse.up();
  await page.getByTestId("s07-recipient").evaluate((el, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, TREASURER);
  await expect(page.getByTestId("s07-sign-stopped")).toBeVisible();
  await page.evaluate(() => (window as unknown as FixtureWindow).__sendWallet.release?.());
  await page.waitForFunction(() => (window as unknown as { __walletSigned?: number }).__walletSigned === 1);
  expect(await counts(page)).toEqual({ requests: 1, submitted: 0 });
});
