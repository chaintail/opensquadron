/**
 * S14 Import transaction on the fixture data. The numbers are the targets of the design intent in
 * the task summary; the last tests paste a transfer, create a proposal through the screen and
 * decode what was sent.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { ComputeBudgetProgram, PublicKey, Keypair } from "@solana/web3.js";
import { decodeStoredMessage } from "@opensquadron/decode";
import { encodeVaultMessage, sha256Hex, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import { VersionedTransaction, TransactionMessage } from "@solana/web3.js";
import type { SignIntent } from "@opensquadron/contracts";
import { MULTISIG, READ_AT, RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { walletInit } from "../../send/check/fakeWallet.ts";
import { toBase58, toBase64, transferBytes } from "./transfer.ts";

const PAGE = "/src/features/import/check/harness.html";
const nbsp = (s: string) => s.replace(/ /g, " ");

async function open(page: Page, o: { case?: string; wallet?: boolean } = {}) {
  if (o.wallet !== false) await page.addInitScript(walletInit, { address: TREASURER });
  await page.clock.setFixedTime(READ_AT + 4_000);
  await page.goto(`${PAGE}?case=${o.case ?? "default"}`);
  await page.getByTestId("s14").waitFor();
  if (o.wallet !== false) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
}

type Bank = { sent: string[]; multisig: string; vault: string };
async function bank(page: Page): Promise<Bank> {
  await page.waitForFunction(() => ((window as unknown as { __opensquadronBanks?: Map<string, unknown> }).__opensquadronBanks?.size ?? 0) > 0);
  return page.evaluate(() => {
    const b = [...(window as unknown as { __opensquadronBanks: Map<string, { sent: string[]; multisig: string; vault: string }> }).__opensquadronBanks.values()][0]!;
    return { sent: [...b.sent], multisig: b.multisig, vault: b.vault };
  });
}

async function paste(page: Page, text: string) {
  await page.getByTestId("s14-text").fill(text);
}

async function pasteTransfer(page: Page, o: { lamports?: bigint; computeBudget?: boolean; format?: "base58" | "base64"; version?: "v0" | "legacy" } = {}) {
  const { vault } = await bank(page);
  const bytes = transferBytes({ vault, to: RECIPIENT, lamports: o.lamports ?? 1_500_000_000n, computeBudget: o.computeBudget ?? false, version: o.version ?? "v0" });
  await paste(page, o.format === "base64" ? toBase64(bytes) : toBase58(bytes));
  return bytes;
}

async function hold(page: Page, testId: string) {
  const btn = page.getByTestId(testId);
  await expect(btn).toBeEnabled();
  const box = (await btn.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
}

test.describe("numeric targets", () => {
  test("the paste field is 156 px or more tall and starts in the top 40% of the window; the create button is 52 px", async ({ page }, info) => {
    await open(page);
    const vh = page.viewportSize()!.height;
    const box = (await page.getByTestId("s14-text").locator("xpath=..").boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(156);
    expect(box.y / vh).toBeLessThanOrEqual(0.4);
    const create = (await page.getByTestId("s14-create").boundingBox())!;
    expect(create.height).toBe(52);
    if (info.project.name === "phone") expect(Math.abs(create.y + create.height + 16 - vh)).toBeLessThanOrEqual(2);
  });

  test("five preview rows, each 44 px or more", async ({ page }) => {
    await open(page);
    const rows = page.locator(".im-row");
    await expect(rows).toHaveCount(5);
    for (const row of await rows.all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test("a decoded action row is 44 px or more, and nothing scrolls sideways at 390", async ({ page }, info) => {
    await open(page);
    await pasteTransfer(page);
    await expect(page.getByTestId("s14-action")).toHaveCount(1);
    expect((await page.getByTestId("s14-action").boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (info.project.name === "phone") expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe("reading the paste", () => {
  test("a base58 transfer decodes through the wording table, with its size and format", async ({ page }) => {
    await open(page);
    const bytes = await pasteTransfer(page);
    await expect(page.getByTestId("s14-action")).toContainText("Send 1.5 SOL to 7xKX...gAsU");
    await expect(page.getByTestId("s14-format")).toHaveText(nbsp(`Base58 ${bytes.length} bytes`));
    await expect(page.getByTestId("s14-preview-pasted")).toContainText(nbsp(`${bytes.length} bytes`));
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Simulated as vault");
    await expect(page.getByTestId("s14-preview-size")).toContainText(nbsp("of 1,232 bytes"));
  });

  test("base64 and legacy read the same", async ({ page }) => {
    await open(page);
    await pasteTransfer(page, { format: "base64", version: "legacy" });
    await expect(page.getByTestId("s14-format")).toContainText("Base64");
    await expect(page.getByTestId("s14-action")).toContainText("Send 1.5 SOL");
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Simulated as vault");
  });

  test("compute budget steps are left out and said so", async ({ page }) => {
    await open(page);
    await pasteTransfer(page, { computeBudget: true });
    await expect(page.getByTestId("s14-leftout")).toHaveText("2 compute budget steps left out.");
  });

  test("text that is not a transaction says so and offers no create", async ({ page }) => {
    await open(page);
    await paste(page, "hello world");
    await expect(page.getByTestId("s14-problem")).toContainText("That is not a transaction.");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
  });

  test("a signature from another key stops the import and names the key", async ({ page }) => {
    await open(page);
    const other = Keypair.generate().publicKey;
    await paste(page, toBase58(transferBytes({ vault: other.toBase58(), to: RECIPIENT, lamports: 5n })));
    await expect(page.getByTestId("s14-problem")).toContainText("It needs a signature from another key.");
    await expect(page.getByTestId("s14-problem-key")).toHaveText(other.toBase58());
    await expect(page.getByTestId("s14-create")).toBeDisabled();
  });

  test("an instruction no decoder knows is flagged", async ({ page }) => {
    await open(page);
    const { vault } = await bank(page);
    const unknown = { programId: Keypair.generate().publicKey, keys: [{ pubkey: new PublicKey(RECIPIENT), isSigner: false, isWritable: true }], data: Buffer.from([9]) };
    await paste(page, toBase58(transferBytes({ vault, to: RECIPIENT, lamports: 5n, extra: [unknown] })));
    await expect(page.getByTestId("s14-flag-UNKNOWN_PROGRAM")).toContainText("Unknown program");
    await expect(page.getByTestId("s14-action")).toHaveCount(2);
    await expect(page.getByTestId("s14-unmeasured")).toHaveText("Balance changes could not be measured.");
  });

  test("a vault that cannot cover the transfer fails the simulation and cannot be created", async ({ page }) => {
    await open(page);
    await pasteTransfer(page, { lamports: 900_000_000_000n });
    await expect(page.getByTestId("s14-simfailed")).toBeVisible();
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Not simulated");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    await expect(page.getByTestId("s14-simulate-again")).toBeVisible();
  });

  test("a transaction too large for one proposal transaction is refused", async ({ page }) => {
    await open(page);
    const { vault } = await bank(page);
    const filler = Array.from({ length: 22 }, () => ({ programId: new PublicKey("11111111111111111111111111111111"), keys: [{ pubkey: new PublicKey(vault), isSigner: true, isWritable: true }, { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }], data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }));
    await paste(page, toBase58(transferBytes({ vault, to: RECIPIENT, lamports: 1n, extra: filler })));
    await expect(page.getByTestId("s14-problem")).toContainText("This does not fit one transaction.");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
  });
});

test.describe("states", () => {
  test("loading keeps the final layout, error offers a retry", async ({ page }) => {
    await open(page, { case: "loading", wallet: false });
    await expect(page.getByTestId("s14")).toHaveAttribute("data-state", "loading");
    await expect(page.locator(".im-row")).toHaveCount(5);
    await page.goto(`${PAGE}?case=error`);
    await expect(page.getByTestId("s14-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("s14-retry")).toHaveText("Try again");
  });

  test("nothing pasted says what to do; a refresh that fails keeps the page and says so", async ({ page }) => {
    await open(page, { wallet: false });
    await expect(page.getByTestId("s14-empty")).toContainText("Paste a transaction from an app.");
    await page.evaluate(() => window.__s14.failNow());
    await expect(page.getByTestId("s14-stale")).toContainText("This is the last read.");
    await expect(page.getByTestId("s14-text")).toBeEnabled();
  });

  test("watching only offers no create", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("opensquadron.watch.v1", "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf"));
    await open(page, { wallet: false });
    await expect(page.getByTestId("s14-stop")).toContainText("Watching only.");
    await expect(page.getByTestId("s14-create")).toHaveCount(0);
  });

  test("without a wallet the transaction still decodes, and the page asks for a wallet", async ({ page }) => {
    await open(page, { wallet: false });
    await page.getByTestId("s14-text").fill(toBase58(transferBytes({ vault: vaultPda(MULTISIG, 0), to: RECIPIENT, lamports: 1n })));
    await expect(page.getByTestId("s14-action")).toContainText("Send 1 lamports".replace("1 lamports", "0.000000001 SOL"));
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Not simulated");
    await expect(page.getByTestId("s14-stop")).toContainText("Connect a wallet to create a proposal.");
  });
});

/** The proposal's vault message, built independently of the screen. */
function expectedHash(vault: string, lamports: bigint): string {
  const bytes = transferBytes({ vault, to: RECIPIENT, lamports });
  const message = TransactionMessage.decompile(VersionedTransaction.deserialize(bytes).message);
  // Compact vault message of the instructions, vault as payer: what Squads stores.
  const compact = new TransactionMessage({ payerKey: new PublicKey(vault), recentBlockhash: PublicKey.default.toBase58(), instructions: message.instructions }).compileToLegacyMessage();
  const h = compact.header;
  const keys = compact.accountKeys.map((k) => k.toBase58());
  return sha256Hex(encodeVaultMessage({
    numSigners: h.numRequiredSignatures,
    numWritableSigners: h.numRequiredSignatures - h.numReadonlySignedAccounts,
    numWritableNonSigners: keys.length - h.numRequiredSignatures - h.numReadonlyUnsignedAccounts,
    accountKeys: keys,
    instructions: compact.compiledInstructions.map((c) => ({ programIdIndex: c.programIdIndex, accountIndexes: [...c.accountKeyIndexes], data: Uint8Array.from(c.data) })),
    addressTableLookups: [],
  }));
}

function checkSent(sent: Bank, action: SignIntent["action"], hash: string) {
  const tx = VersionedTransaction.deserialize(Buffer.from(sent.sent[0]!, "base64"));
  const ix = TransactionMessage.decompile(tx.message).instructions;
  const budget = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2);
  const heap = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 1);
  const names = ["vault_transaction_create", "proposal_create", ...(action === "vault.createAndApprove" ? ["proposal_approve"] : [])];
  const prepared = { txB64: sent.sent[0]!, purpose: "proposal.create" as const, multisig: sent.multisig, transactionIndex: "1", feePayer: TREASURER, requiredSigners: [TREASURER],
    squadsInstructions: names, preludePrograms: [], computeUnitLimit: budget ? budget.data.readUInt32LE(1) : 0, ...(heap ? { heapBytes: heap.data.readUInt32LE(1) } : {}), lastValidBlockHeight: 1 };
  const result = verifyPrepared(prepared, TREASURER, { action, multisig: sent.multisig, vaultIndex: 0, transactionIndex: "1", payloadHash: hash });
  expect(result.ok, result.ok ? "" : result.refusal.message).toBe(true);
  if (!result.ok) throw new Error("unreachable");
  return decodeStoredMessage(encodeVaultMessage(result.tx.squads[0]!.innerMessage!), { encoding: "compact" });
}

test.describe("creating", () => {
  test("a pasted base58 transfer decodes, simulates and becomes a proposal on the squadron", async ({ page }) => {
    await open(page);
    await pasteTransfer(page, { computeBudget: true });
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Simulated as vault");
    await page.getByTestId("s14-create").click();
    await expect(page.getByTestId("s14-sign")).toContainText("Send 1.5 SOL to 7xKX");
    // A tap is not a signature: nothing is sent until the hold completes.
    await page.getByTestId("s14-hold").click().catch(() => undefined);
    expect((await bank(page)).sent.length).toBe(0);
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    await expect(page).toHaveURL(/\/proposals\/1$/);

    const sent = await bank(page);
    expect(sent.sent.length).toBe(1);
    const { actions, flags } = checkSent(sent, "vault.create", expectedHash(sent.vault, 1_500_000_000n));
    expect(flags).toEqual([]);
    expect(actions).toEqual([{ kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: sent.vault, to: RECIPIENT, amount: "1.5" }]);
  });

  test("create and approve", async ({ page }) => {
    await open(page);
    await pasteTransfer(page, { format: "base64", version: "legacy", lamports: 2_000_000_000n });
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Simulated as vault");
    await page.getByTestId("s14-create-menu").click();
    await page.getByTestId("s14-create-approve").click();
    await expect(page.getByTestId("s14-hold")).toHaveAccessibleName(/Hold to create and approve/);
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    const sent = await bank(page);
    checkSent(sent, "vault.createAndApprove", expectedHash(sent.vault, 2_000_000_000n));
  });

  test("releasing the hold early sends nothing", async ({ page }) => {
    await open(page);
    await pasteTransfer(page);
    await expect(page.getByTestId("s14-sim-tag")).toHaveText("Simulated as vault");
    await page.getByTestId("s14-create").click();
    await page.getByTestId("s14-hold").waitFor();
    await hold(page, "s14-hold");
    await page.waitForTimeout(400);
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect((await bank(page)).sent.length).toBe(0);
    await expect(page.getByTestId("s14-hold")).toHaveAttribute("data-phase", "idle");
  });
});
