/**
 * S14 Import transaction on the fixture data. The numbers are the targets of the design intent in
 * the task summary; the last tests paste a transfer, create a proposal through the screen and
 * decode what was sent.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { ComputeBudgetProgram, PublicKey, Keypair } from "@solana/web3.js";
import { decodeStoredMessage } from "@opensquadron/decode";
import { encodeVaultMessage, multisigPda, sha256Hex, SQUADS_PROGRAM_ID, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import { VersionedTransaction, TransactionMessage } from "@solana/web3.js";
import type { SignIntent } from "@opensquadron/contracts";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import type { AppRequest } from "../request.ts";
import { MULTISIG, READ_AT, RECIPIENT } from "../../send/check/constants.ts";
import type { WalletControl } from "../../send/check/fakeWallet.ts";
import type { Bank as DevBank } from "../../send/dev/bank.ts";
import { changeBeforeRelease, installTransferWallet, verifiedPayer } from "../../send/check/signingWallet.ts";
import { toBase58, toBase64, transferBytes } from "./transfer.ts";
import vector from "./site-payments.json" with { type: "json" };
import lookup from "./site-payments-lookups.json" with { type: "json" };
import { changeLookup, installLookupBank, lookupCounts } from "./lookupBank.ts";
import { packedPayment, token2022 } from "./packed.ts";
import { installTokenBank } from "./tokenBank.ts";
import { first, second, mint, mixedPayments } from "./payments.ts";

const PAGE = "/src/features/import/check/harness.html";
const nbsp = (s: string) => s.replace(/ /g, " ");

test.beforeEach(async ({ context, baseURL }) => {
  await context.route("**/*", route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
});

async function open(page: Page, o: { case?: string; wallet?: boolean; query?: string } = {}) {
  if (o.wallet !== false) await installTransferWallet(page);
  await page.clock.setFixedTime(READ_AT + 4_000);
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("requestfailed", (r) => failures.push(r.url().split("?")[0] + " " + r.failure()?.errorText));
  page.on("response", (r) => { if (r.status() >= 400) failures.push(r.url().split("?")[0] + " " + r.status()); });
  await page.goto(`${PAGE}?case=${o.case ?? "default"}&${o.query ?? ""}`);
  await page.getByTestId("s14").or(page.getByTestId("s14-app-invalid")).waitFor({ timeout: 15_000 }).catch(() => {
    throw new Error("Import harness failed to mount " + page.url() + " " + failures.slice(0, 4).join("\n"));
  });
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
  await btn.scrollIntoViewIfNeeded();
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
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    await expect(page.getByTestId("s14-problem")).toContainText("Review only");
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
  return reviewedHash(vault, transferBytes({ vault, to: RECIPIENT, lamports }));
}

function reviewedHash(vault: string, bytes: Uint8Array) {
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

async function checkSent(page: Page, sent: Bank, action: SignIntent["action"], hash: string, vaultIndex = 0) {
  const payer = await verifiedPayer(page, sent.sent[0]!);
  const tx = VersionedTransaction.deserialize(Buffer.from(sent.sent[0]!, "base64"));
  const ix = TransactionMessage.decompile(tx.message).instructions;
  const budget = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2);
  const heap = ix.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 1);
  const names = ["vault_transaction_create", "proposal_create", ...(action === "vault.createAndApprove" ? ["proposal_approve"] : [])];
  expect(tx.signatures[0]!.some(Boolean)).toBe(true);
  tx.signatures[0]!.fill(0);
  const prepared = { txB64: toBase64(tx.serialize()), purpose: "proposal.create" as const, multisig: sent.multisig, transactionIndex: "1", feePayer: payer, requiredSigners: [payer],
    squadsInstructions: names, preludePrograms: [], computeUnitLimit: budget ? budget.data.readUInt32LE(1) : 0, ...(heap ? { heapBytes: heap.data.readUInt32LE(1) } : {}), lastValidBlockHeight: 1 };
  const result = verifyPrepared(prepared, payer, { action, multisig: sent.multisig, vaultIndex, transactionIndex: "1", payloadHash: hash });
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
    const { actions, flags } = await checkSent(page, sent, "vault.create", expectedHash(sent.vault, 1_500_000_000n));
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
    await checkSent(page, sent, "vault.createAndApprove", expectedHash(sent.vault, 2_000_000_000n));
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

type Controls = { __sendWallet: WalletControl; __opensquadronBanks: Map<string, DevBank> };

async function counts(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as Controls;
    return { calls: w.__sendWallet.calls, sends: [...w.__opensquadronBanks.values()].reduce((n, bank) => n + bank.sent.length, 0) };
  });
}

async function review(page: Page) {
  await pasteTransfer(page);
  await page.getByTestId("s14-create").click();
  await expect(page.getByTestId("s14-hold")).toBeEnabled();
}

const appMultisig = multisigPda(snapshot.createKey);
const appVault = vaultPda(appMultisig, 1);
const appTransfer = { vault: appVault, to: RECIPIENT, lamports: 1_234_567_890n };
const appRequest: AppRequest = {
  multisig: appMultisig, vaultAddress: appVault, vaultIndex: 1,
  origin: "https://treasury-operations-international.payments-and-reporting.staging.example:8443",
  transaction: toBase64(transferBytes(appTransfer)),
};

async function openApp(page: Page, options: { wallet?: boolean; devnet?: boolean; mismatch?: boolean; request?: AppRequest } = {}) {
  await page.addInitScript(({ request, devnet, mismatch }) => {
    window.__s14Site = { request, results: [], declines: 0, mismatch };
    if (devnet) localStorage.setItem("opensquadron.settings.v1", JSON.stringify({ version: 1, network: "devnet" }));
  }, { request: options.request ?? appRequest, devnet: !!options.devnet, mismatch: !!options.mismatch });
  // Route parameters cannot edit what the site asked the member to review.
  await open(page, { case: "app", query: "vault=0&origin=https://example.org&transaction=BAD", wallet: options.wallet !== false });
}

function siteReplies(page: Page) {
  return page.evaluate(() => {
    const { results, declines } = window.__s14Site!;
    return { results, declines };
  });
}

test.describe("several payments in one transaction", () => {
  const payment = (scope: Page | Locator, n: number) => scope.locator(`[data-payment="${n}"]`);
  const site = { ...appRequest, vaultAddress: vector.vault, vaultIndex: vector.vaultIndex, transaction: vector.v0.transaction };

  async function onScreen(control: Locator) {
    await control.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect.poll(() => control.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        r.height >= 44 && r.width >= 44 &&
        [r.left + 5, r.right - 5].every(x => [r.top + 5, r.bottom - 5].every(y =>
          el.contains(document.elementFromPoint(x, y))));
    })).toBe(true);
  }

  async function fits(scope: Locator) {
    const clipped = await scope.evaluate(el => {
      const nodes = [...el.querySelectorAll(".im-key, .im-totals, .im-action, .im-repeat, .im-app-site, .im-kv, [data-testid=s14-preview-rent]")];
      return nodes.filter(node => {
        const r = node.getBoundingClientRect();
        return !r.width || r.left < -1 || r.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1 ||
          node.scrollHeight > node.clientHeight + 1;
      }).map(node => node.className);
    });
    expect(clipped).toEqual([]);
    expect(await scope.evaluate(el => document.documentElement.scrollWidth <= innerWidth && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }

  for (const create of [false, true]) test("Token-2022 ImmutableOwner exact website payment " +
    (create ? "creates its ATA" : "to an existing ATA"), async ({ page, isMobile }) => {
    if (isMobile && create) await page.setViewportSize({ width: 320, height: 720 });
    await page.emulateMedia({ colorScheme: create ? "light" : "dark", reducedMotion: "reduce" });
    const f = packedPayment(appVault, { create, version: create ? "legacy" : "v0" });
    const state = await installTokenBank(page, f);
    await openApp(page, { request: { ...appRequest, transaction: f.transaction } });
    const next = page.getByTestId("s14-create");
    await expect(next).toBeEnabled();
    for (const reviewing of [false, true]) {
      if (reviewing) {
        await next.press("Enter");
        await expect(page.getByTestId("s14-hold")).toBeEnabled();
      }
      const scope = reviewing ? page.getByRole("dialog") : page.getByTestId("s14");
      await expect(scope).toContainText(appRequest.origin);
      const line = payment(scope, 1);
      for (const term of ["Token-2022", "6 decimals", "9007199254.740993", "unverified token",
        f.source, f.target, f.mint, f.owner, f.vault, token2022]) await expect(line).toContainText(term);
      await expect(line.getByTestId("s14-token-layout")).toContainText(create
        ? "The new account will have a fixed owner." : "Recipient owner is fixed.");
      if (create) await expect(line.getByTestId("s14-deposit")).toContainText("0.00207408");
      await fits(scope);
      await onScreen(reviewing ? page.getByTestId("s14-hold") : next);
      expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
    }
    await page.getByTestId("s14-hold").focus();
    await page.keyboard.down("Space");
    try { await page.waitForURL("**/proposals/1", { timeout: 15_000 }); }
    finally { await page.keyboard.up("Space"); }
    expect(state.reads).toBeGreaterThanOrEqual(6);
    expect(state.simulated).toBeGreaterThanOrEqual(3);
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    const decoded = await checkSent(page, await bank(page), "vault.create",
      reviewedHash(appVault, Buffer.from(f.transaction, "base64")), 1);
    expect(decoded.actions.at(-1)).toMatchObject({ kind: "transfer", amount: "9007199254.740993",
      from: f.source, to: f.target, asset: { mint: f.mint, decimals: 6 } });
    expect(await siteReplies(page)).toEqual({ results: [{ status: "submitted", index: "1" }], declines: 0 });
  });

  test("Token-2022 disallows other extensions before opening a wallet", async ({ page }) => {
    const f = packedPayment(appVault);
    f.rows.get(f.target)!.data[166] = 2;
    await installTokenBank(page, f);
    await openApp(page, { request: { ...appRequest, transaction: f.transaction } });
    await expect(page.getByTestId("s14-problem")).toContainText("only ImmutableOwner");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
    await page.getByTestId("s14-decline").click();
    expect(await siteReplies(page)).toEqual({ results: [], declines: 1 });
  });

  test("Token-2022 refuses a changed owner layout after wallet confirmation", async ({ page }) => {
    const f = packedPayment(appVault);
    await installTokenBank(page, f);
    await openApp(page, { request: { ...appRequest, transaction: f.transaction } });
    await page.getByTestId("s14-create").click();
    await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
    await page.mouse.up();
    const to = f.rows.get(f.target)!;
    to.data = to.data.subarray(0, 165);
    await page.evaluate(() => (window as unknown as Controls).__sendWallet.release?.());
    await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
  });

  for (const source of ["website", "paste"] as const) {
    test(`verified lookup payments keep every resolved index and proposal exact for ${source}`, async ({ page, isMobile }) => {
      await installLookupBank(page);
      await page.emulateMedia({ colorScheme: source === "website" ? "dark" : "light", reducedMotion: "reduce" });
      const packet = source === "website" ? lookup.sol : lookup.mixed;
      if (source === "website") await openApp(page, { request: { ...site, transaction: packet.transaction } });
      else {
        if (isMobile) await page.setViewportSize({ width: 320, height: 720 });
        await open(page);
        await paste(page, packet.transaction);
      }
      const create = page.getByTestId("s14-create");
      await expect(create).toBeEnabled();
      for (const review of [false, true]) {
        if (review) {
          await create.press("Enter");
          await expect(page.getByTestId("s14-hold")).toBeEnabled();
        }
        const scope = review ? page.getByRole("dialog") : page.getByTestId("s14");
        if (source === "website") await expect(scope).toContainText(site.origin);
        await expect(scope.getByTestId("s14-totals")).toContainText("4 payments · 3 recipients");
        const tables = scope.getByTestId("s14-lookups");
        const summary = tables.locator("summary");
        await expect(summary).toHaveText("2 lookup tables verified");
        await onScreen(summary);
        await summary.press("Enter");
        await expect(tables).toContainText("The proposal stores the resolved addresses directly.");
        await expect(tables).toContainText(packet.messageSha256);
        for (const [i, ref] of packet.lookups.entries()) {
          const row = tables.getByTestId("s14-lookup").nth(i);
          const account = lookup.tables[i]!;
          await expect(row).toContainText(ref.table);
          await expect(row).toContainText(account.dataHash);
          for (const index of ref.writable) {
            await expect(row).toContainText("Writable · index " + index);
            await expect(row).toContainText(account.addresses[index]!);
          }
          for (const index of ref.readonly) {
            await expect(row).toContainText("Read only · index " + index);
            await expect(row).toContainText(account.addresses[index]!);
          }
        }
        if (source === "paste") {
          await expect(scope.getByTestId("s14-total").last()).toContainText("4.000001 USDC");
          await expect(scope.getByTestId("s14-deposit")).toHaveCount(2);
          await expect(payment(scope, 2)).toContainText(first);
          await expect(payment(scope, 3)).toContainText(second);
        }
        await fits(scope);
        await onScreen(review ? page.getByTestId("s14-hold") : create);
        expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
      }
      const before = await lookupCounts(page);
      await page.getByTestId("s14-hold").focus();
      await page.keyboard.down("Space");
      try { await page.waitForURL("**/proposals/1", { timeout: 15_000 }); }
      finally { await page.keyboard.up("Space"); }
      const after = await lookupCounts(page);
      expect(after.clocks - before.clocks).toBeGreaterThanOrEqual(4);
      expect(after.reads - before.reads).toBeGreaterThanOrEqual(4);
      expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
      await checkSent(page, await bank(page), "vault.create", packet.inlineCompactSha256);
      if (source === "website")
        expect(await siteReplies(page)).toEqual({ results: [{ status: "submitted", index: "1" }], declines: 0 });
    });
  }

  test("unverified lookup addresses and old observations never open a wallet", async ({ page }) => {
    await installLookupBank(page, "stale");
    await openApp(page, { request: { ...site, transaction: lookup.sol.transaction } });
    for (const [mode, reason] of [["stale", "out of date"], ["closed", "missing or closed"], ["disagree", "Endpoints disagree"]] as const) {
      if (mode !== "stale") {
        await changeLookup(page, mode);
        await page.getByTestId("s14-simulate-again").click();
      }
      await expect(page.getByTestId("s14-problem")).toContainText(reason);
      await expect(page.getByTestId("s14-totals")).toHaveCount(0);
      await expect(page.getByTestId("s14-create")).toBeDisabled();
      expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
    }
    await changeLookup(page, "ready");
    await page.getByTestId("s14-simulate-again").click();
    await expect(page.getByTestId("s14-create")).toBeEnabled();
    await page.getByTestId("s14-decline").click();
    expect(await siteReplies(page)).toEqual({ results: [], declines: 1 });
  });

  for (const stage of ["hold", "wallet"] as const) {
    test(`a changed lookup during ${stage} blocks the entire website request`, async ({ page }) => {
      await installLookupBank(page);
      await openApp(page, { request: { ...site, transaction: lookup.mixed.transaction } });
      await page.getByTestId("s14-create").click();
      await expect(page.getByTestId("s14-hold")).toBeEnabled();
      if (stage === "hold") await changeLookup(page, "changed");
      else await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
      await hold(page, "s14-hold");
      if (stage === "wallet") {
        await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
        await changeLookup(page, "changed");
        await page.evaluate(() => (window as unknown as Controls).__sendWallet.release?.());
      }
      await expect(page.getByTestId("s14-sign-stopped")).toContainText("lookup table changed");
      await page.mouse.up();
      expect(await counts(page)).toEqual({ calls: stage === "wallet" ? 1 : 0, sends: 0 });
      expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
    });
  }

  test("website, four ordered payments, total and repeated recipient survive review and exact wallet bytes", async ({ page, isMobile }) => {
    const scheme = isMobile ? "dark" : "light";
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await openApp(page, { request: site });
    const create = page.getByTestId("s14-create");
    await expect(create).toBeEnabled();
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(scheme);
    await expect(page.getByTestId("s14-create-menu")).toHaveCount(0);
    for (const review of [false, true]) {
      const scope = review ? page.getByRole("dialog") : page.getByTestId("s14");
      if (review) {
        await create.focus();
        await page.keyboard.press("Enter");
        await expect(page.getByTestId("s14-hold")).toBeEnabled();
      }
      await expect(scope).toContainText(site.origin);
      await expect(scope).toContainText("Mainnet");
      await expect(scope).toContainText(vector.vault);
      await expect(scope.getByTestId("s14-totals")).toContainText("4 payments · 3 recipients");
      await expect(scope.getByTestId("s14-total")).toContainText(vector.total + " SOL");
      await expect(scope.getByTestId("s14-total")).toContainText("Native · 9 decimals");
      await expect(scope.getByTestId("s14-repeat")).toContainText("Repeats payment 1. Both count.");
      await expect(scope.getByTestId("s14-repeat")).toContainText("0.246913578 SOL");
      for (const [index, line] of vector.payments.entries()) {
        const row = payment(scope, index + 1);
        await expect(row).toContainText(line.amount + " SOL");
        await expect(row.getByTestId("s14-key")).toHaveText(line.recipient);
      }
      await expect(scope).toContainText("0.0037 SOL");
      await fits(scope);
      await onScreen(review ? page.getByTestId("s14-hold") : create);
      expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
      expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
    }
    await page.getByTestId("s14-hold").focus();
    await page.keyboard.down("Space");
    try { await page.waitForURL("**/proposals/1"); }
    finally { await page.keyboard.up("Space"); }
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    expect(await siteReplies(page)).toEqual({ results: [{ status: "submitted", index: "1" }], declines: 0 });
    const { actions } = await checkSent(page, await bank(page), "vault.create", vector.v0.compactSha256);
    expect(actions.map(a => a.kind === "transfer" && [a.to, a.amount])).toEqual(vector.payments.map(p => [p.recipient, p.amount]));
  });

  test("website review separates native payments from checked token amounts and per-account deposits", async ({ page, isMobile }) => {
    await page.emulateMedia({ colorScheme: isMobile ? "light" : "dark", reducedMotion: "reduce" });
    const { message, source, targets } = mixedPayments(appVault, "legacy");
    const wire = new VersionedTransaction(message).serialize();
    await openApp(page, { request: { ...appRequest, transaction: toBase64(wire) } });
    if (isMobile) await page.setViewportSize({ width: 320, height: 720 });
    const create = page.getByTestId("s14-create");
    await expect(create).toBeEnabled();
    for (const review of [false, true]) {
      const scope = review ? page.getByRole("dialog") : page.getByTestId("s14");
      if (review) {
        await create.click();
        await expect(page.getByTestId("s14-hold")).toBeEnabled();
      }
      await expect(scope).toContainText(appRequest.origin);
      await expect(scope).toContainText(appVault);
      await expect(scope.getByTestId("s14-total")).toHaveCount(2);
      await expect(scope.getByTestId("s14-total").first()).toContainText("0.123456789 SOL");
      const token = scope.getByTestId("s14-total").last();
      await expect(token).toContainText("4.000001 USDC");
      await expect(token).toContainText(mint);
      await expect(token).toContainText("SPL Token · 6 decimals");
      await expect(scope.getByTestId("s14-repeat")).toContainText("Same recipient as payment 2");
      await expect(scope.getByTestId("s14-repeat")).toContainText("1.000002 USDC");
      for (const [index, amount] of ["1.000001", "2.999999", "0.000001"].entries()) {
        const item = payment(scope, index + 2);
        await expect(item).toContainText(amount + " USDC");
        await expect(item).toContainText("6 decimals");
        for (const value of [source, targets[index % 2]!, index === 1 ? second : first, mint]) {
          await expect(item).toContainText(value);
        }
      }
      await expect(scope.getByTestId("s14-deposit")).toHaveCount(2);
      await expect(scope.getByTestId("s14-deposit").last()).toContainText("0.00203928 SOL");
      await expect(scope.getByTestId("s14-changes")).toContainText("0.00407856 SOL for account rent");
      await expect(scope).toContainText("0.0037 SOL");
      await fits(scope);
      await onScreen(review ? page.getByTestId("s14-hold") : create);
    }
    await page.getByTestId("s14-hold").focus();
    await page.keyboard.down("Space");
    try { await page.waitForURL("**/proposals/1"); }
    finally { await page.keyboard.up("Space"); }
    expect(await siteReplies(page)).toEqual({ results: [{ status: "submitted", index: "1" }], declines: 0 });
    const { actions } = await checkSent(page, await bank(page), "vault.create", reviewedHash(appVault, wire), 1);
    expect(actions.map(a => a.kind)).toEqual(["transfer", "token.account.create", "transfer", "token.account.create", "transfer", "transfer"]);
  });

  test("pasted legacy payments show the measured rent through review and create exactly one proposal", async ({ page }) => {
    await open(page);
    await bank(page);
    await page.evaluate(owner => {
      const { rpc } = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
      const simulate = rpc.simulate;
      rpc.simulate = async (tx, options) => {
        const result = await simulate(tx, options);
        const [account, proposal] = result.accounts ?? [];
        if (account?.owner === owner && proposal?.owner === owner) account.lamports = "4200000";
        return result;
      };
    }, SQUADS_PROGRAM_ID);
    await paste(page, vector.legacy.transaction);
    await expect(page.getByTestId("s14-preview-rent")).toContainText("0.0059 SOL");
    const create = page.getByRole("button", { name: "Review proposal", exact: true });
    await create.press("Enter");
    const sheet = page.getByTestId("s14-sign");
    await expect(sheet).toContainText("0.0059 SOL");
    await expect(sheet.getByTestId("s14-total")).toContainText(vector.total + " SOL");
    await expect(sheet.getByTestId("s14-review-origin")).toHaveCount(0);
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
    const confirm = sheet.getByTestId("s14-hold");
    await expect(confirm).toBeEnabled();
    await confirm.focus();
    await expect(confirm).toBeFocused();
    await page.keyboard.down("Space");
    try { await page.waitForURL("**/proposals/1", { timeout: 12_000 }); }
    finally { await page.keyboard.up("Space"); }
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    const { actions } = await checkSent(page, await bank(page), "vault.create", vector.legacy.compactSha256);
    expect(actions.map(a => a.kind === "transfer" && [a.to, a.amount])).toEqual(vector.payments.map(p => [p.recipient, p.amount]));
  });

  test("pasting a legacy transaction keeps one proposal and checks a late change at a later recipient", async ({ page }) => {
    await open(page);
    await paste(page, toBase58(Buffer.from(vector.legacy.transaction, "base64")));
    const create = page.getByTestId("s14-create");
    await expect(create).toBeEnabled();
    await expect(page.getByTestId("s14-totals")).toContainText("4 payments · 3 recipients");
    await expect(page.getByTestId("s14-total")).toContainText(vector.total + " SOL");
    await expect(page.getByTestId("s14-app-origin")).toHaveCount(0);
    await create.click();
    await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
    await page.mouse.up();
    await changeBeforeRelease(page, "recipient account", vector.payments[2]!.recipient);
    await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
  });

  test("a new token account redirected while the wallet is open blocks the whole request and its callback", async ({ page }) => {
    const { message, targets } = mixedPayments(appVault);
    await openApp(page, { request: { ...appRequest, transaction: toBase64(new VersionedTransaction(message).serialize()) } });
    await page.getByTestId("s14-create").click();
    await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
    await page.mouse.up();
    await page.evaluate(target => {
      const { rpc } = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
      const simulate = rpc.simulate;
      rpc.simulate = async (tx, options) => {
        const result = await simulate(tx, options);
        const entry = result.accounts?.find(a => a?.address === target);
        if (entry) {
          const data = Uint8Array.from(atob(entry.dataB64), c => c.charCodeAt(0));
          data[32] = data[32]! ^ 1;
          entry.dataB64 = btoa(String.fromCharCode(...data));
        }
        return result;
      };
      (window as unknown as Controls).__sendWallet.release?.();
    }, targets[1]!);
    await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
  });

  test("unverified owners are visible without connecting, and two packets together never become a review", async ({ page }) => {
    const { message } = mixedPayments(appVault);
    await openApp(page, { request: { ...appRequest, transaction: toBase64(new VersionedTransaction(message).serialize()) }, wallet: false });
    await expect(page.getByTestId("s14-totals")).toContainText("Owners unverified");
    await expect(payment(page, 2)).toContainText("Recipient owner unverified");
    await expect(page.getByTestId("s14-preview-rent")).toContainText("—");
    await expect(page.getByTestId("s14-create")).toHaveCount(0);
    const wire = Buffer.from(site.transaction, "base64");
    await page.evaluate(data => window.__s14Site!.replace?.(data), { ...site, transaction: toBase64(Buffer.concat([wire, wire])) });
    await expect(page.getByTestId("s14-app-invalid")).toBeVisible();
    await expect(page.getByTestId("s14-totals")).toHaveCount(0);
    await page.getByTestId("s14-decline").click();
    expect(await siteReplies(page)).toEqual({ results: [], declines: 1 });
  });
});

test.describe("app requests", () => {
  test("the complete origin and vault stay visible through a human proposal-only review", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await openApp(page);
    const banner = page.getByTestId("s14-app");
    await expect(banner).toContainText("Vault 1");
    await expect(banner).toContainText(appVault);
    await expect(page.getByTestId("s14-action")).toContainText("Send 1.23456789 SOL");
    for (const field of ["text", "file", "vault", "paste", "create-menu"]) await expect(page.getByTestId("s14-" + field)).toHaveCount(0);
    for (const id of ["s14-app-origin", "s14-review-origin"]) {
      const site = page.getByTestId(id);
      await expect(site).toHaveText(appRequest.origin);
      expect(await site.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 &&
        el.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (id === "s14-app-origin") await page.getByTestId("s14-create").click();
    }
    const holdButton = page.getByTestId("s14-hold");
    await expect(holdButton).toHaveAccessibleName("Hold to create");
    await expect(holdButton).toBeEnabled();
    await expect(page.getByRole("dialog")).toContainText(appVault);
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
    await holdButton.focus();
    await page.keyboard.down("Space");
    await expect(page).toHaveURL(new RegExp(`/s/${appMultisig}/proposals/1$`));
    await page.keyboard.up("Space");
    expect(await siteReplies(page)).toEqual({ results: [{ status: "submitted", index: "1" }], declines: 0 });
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    await checkSent(page, await bank(page), "vault.create", expectedHash(appVault, appTransfer.lamports), 1);
  });

  test("a disconnected visitor can decline without starting a wallet or sending a result", async ({ page }) => {
    await openApp(page, { wallet: false });
    await expect(page.getByTestId("s14-stop")).toContainText("Connect a wallet");
    await expect(page.getByTestId("s14-create")).toHaveCount(0);
    await page.getByTestId("s14-decline").click();
    await expect(page.getByTestId("s14-cancelled")).toBeVisible();
    expect(await siteReplies(page)).toEqual({ results: [], declines: 1 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("malformed, signed, non-vault and mismatched requests never expose a creation control", async ({ page }) => {
    const signed = transferBytes(appTransfer);
    signed[1] = 9;
    const invalid = [
      { transaction: "AAAA" }, { transaction: toBase64(signed) }, { transaction: toBase64(transferBytes({ ...appTransfer, payer: RECIPIENT })) },
      { vaultIndex: 0 }, { origin: "http://example.org" },
    ];
    await openApp(page, { wallet: false });
    for (const change of invalid) {
      await page.evaluate(next => window.__s14Site!.replace!(next), { ...appRequest, ...change });
      await expect(page.getByTestId("s14-app-invalid")).toBeVisible();
      await expect(page.getByTestId("s14-create")).toHaveCount(0);
      await page.evaluate(next => window.__s14Site!.replace!(next), appRequest);
      await expect(page.getByTestId("s14-app")).toBeVisible();
    }
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
  });

  test("a request cannot be reviewed on devnet", async ({ page }) => {
    await openApp(page, { devnet: true, wallet: false });
    await expect(page.getByTestId("s14-app-invalid")).toContainText("Mainnet");
    await expect(page.getByTestId("s14-create")).toHaveCount(0);
    await page.getByTestId("s14-decline").click();
    expect(await siteReplies(page)).toEqual({ results: [], declines: 1 });
  });

  test("a different vault reported by the current provider blocks the request", async ({ page }) => {
    await openApp(page, { mismatch: true });
    await expect(page.getByTestId("s14-app-vault-changed")).toBeVisible();
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
  });

  test("withdrawal during the transfer network check prevents wallet release", async ({ page }) => {
    await openApp(page);
    await page.getByTestId("s14-create").click();
    await page.evaluate(() => {
      const fetch = window.fetch;
      window.fetch = async (url, init) => {
        const reply = await fetch(url, init);
        if (typeof init?.body === "string" && init.body.includes("getGenesisHash")) window.__s14Site!.revoked = true;
        return reply;
      };
    });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
    await page.mouse.up();
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
  });

  for (const issue of ["revocation", "replacement", "stale index"] as const) {
    test(`a late wallet response after ${issue} cannot broadcast or report a result`, async ({ page }) => {
      await openApp(page);
      await page.getByTestId("s14-create").click();
      await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
      await hold(page, "s14-hold");
      await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
      await page.mouse.up();
      if (issue === "stale index") {
        await page.evaluate(() => {
          const bank = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
          const read = bank.rpc.readVerified;
          bank.rpc.readVerified = async (keys, options) => {
            const result = await read(keys, options);
            const account = result.accounts[keys.indexOf(bank.multisig)];
            if (account) {
              const bytes = Uint8Array.from(atob(account.dataB64), c => c.charCodeAt(0));
              bytes[8 + 32 + 32 + 2 + 4] = 1; // another member has already used the proposed index
              account.dataB64 = btoa(String.fromCharCode(...bytes));
            }
            return result;
          };
        });
      } else {
        const replacement = issue === "replacement" ? { ...appRequest, transaction: toBase64(transferBytes({ ...appTransfer, lamports: 1n })) } : null;
        await page.evaluate(next => window.__s14Site!.replace!(next), replacement);
        await expect(page.getByTestId("s14-sign-wallet")).toHaveCount(0);
        if (!replacement) await expect(page.getByTestId("s14-cancelled")).toBeVisible();
        else await expect(page.getByTestId("s14-action")).toContainText("0.000000001");
      }
      await page.evaluate(() => (window as unknown as Controls).__sendWallet.release?.());
      await page.waitForFunction(() => (window as unknown as { __walletSigned?: number }).__walletSigned === 1);
      if (issue === "stale index") await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
      expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
      expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
      expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.import.pending.")))).toBe(false);
    });
  }

  for (const next of ["status", "different request"] as const) {
    test(`pending reports once and stays separate from ${next}`, async ({ page }) => {
      await openApp(page);
      await page.getByTestId("s14-create").click();
      await page.evaluate(() => {
        const bank = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
        const confirm = bank.rpc.confirm;
        bank.rpc.confirm = async () => {
          bank.rpc.confirm = confirm;
          throw new Error("No confirmation yet.");
        };
      });
      await hold(page, "s14-hold");
      await expect(page).toHaveURL(new RegExp(`/s/${appMultisig}/import\\?vault=1$`));
      await page.mouse.up();
      await expect(page.getByTestId("s14-recovery")).toContainText("Proposal #1");
      expect(await siteReplies(page)).toEqual({ results: [{ status: "pending", index: "1" }], declines: 0 });
      expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
      await checkSent(page, await bank(page), "vault.create", expectedHash(appVault, appTransfer.lamports), 1);
      if (next === "different request") {
        await page.evaluate(() => { window.__s14Site!.request.origin = "https://another.example"; });
        await page.goBack();
        await expect(page.getByTestId("s14-app-origin")).toHaveText("https://another.example");
        await expect(page.getByTestId("s14-recovery")).toContainText("previous proposal");
        await expect(page.getByTestId("s14-create")).toBeDisabled();
      }
      await page.getByTestId("s14-resume").click();
      await expect(page).toHaveURL(new RegExp(`/s/${appMultisig}/proposals/1$`));
      expect(await siteReplies(page)).toEqual({ results: [{ status: "pending", index: "1" }], declines: 0 });
      expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    });
  }
});

test.describe("source and input recovery", () => {
  test("explicit nonzero vault, binary file, discarded signatures and a keyboard hold use the reviewed accounts", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, { case: "vault", query: "vault=1" });
    await expect(page.getByTestId("s14-vault")).toHaveValue("1");
    const dev = await bank(page);
    expect(dev.vault).toBe(vaultPda(dev.multisig, 1));
    const tx = VersionedTransaction.deserialize(transferBytes({ vault: dev.vault, to: RECIPIENT, lamports: 1_234_567_890n }));
    tx.signatures[0]!.fill(17);
    await page.getByTestId("s14-file").setInputFiles({ name: "transfer.tx", mimeType: "application/octet-stream", buffer: Buffer.from(tx.serialize()) });
    await expect(page.getByTestId("s14-signatures")).toBeVisible();
    await expect(page.getByTestId("s14-changes")).toContainText("5.76543211");
    await page.getByTestId("s14-create").click();
    const dialog = page.getByRole("dialog");
    for (const value of ["Vault 1", dev.multisig, dev.vault, RECIPIENT, "1.23456789", await installTransferWallet(page)]) await expect(dialog).toContainText(value);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const confirm = page.getByTestId("s14-hold");
    await expect(confirm).toBeEnabled();
    await confirm.focus();
    await page.keyboard.down("Space");
    await expect(page.getByTestId("s14-toast")).toHaveText("Proposal #1 created");
    await page.keyboard.up("Space");
    const sent = await bank(page);
    await checkSent(page, sent, "vault.create", expectedHash(sent.vault, 1_234_567_890n), 1);
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
  });

  test("ambiguous, malformed and unavailable vault links cannot fall back to the first vault", async ({ page }) => {
    for (const query of ["vault=00", "vault=1&vault=0", "vault=256", "vault=-1"]) {
      await page.goto(`${PAGE}?${query}`);
      await expect(page.getByTestId("s14-invalid-selection")).toBeVisible();
      await expect(page.getByTestId("s14-text")).toHaveCount(0);
    }
    await open(page, { query: "vault=239" });
    await expect(page.getByTestId("s14-unavailable-vault")).toBeVisible();
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    await page.getByTestId("s14-vault").selectOption("0");
    await pasteTransfer(page);
    await expect(page.getByTestId("s14-create")).toBeEnabled();
    await page.getByTestId("s14-vault").selectOption("1");
    await expect(page.getByTestId("s14-problem")).toContainText("another key");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
  });

  test("oversized paste, clipboard denial and late callbacks never unlock an old review", async ({ page }) => {
    await open(page);
    const bytes = await pasteTransfer(page);
    await expect(page.getByTestId("s14-create")).toBeEnabled();
    await paste(page, toBase64(bytes) + " ".repeat(4097));
    await expect(page.getByTestId("s14-input-error")).toContainText("too long");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { readText: () => Promise.reject(new Error("no clipboard")) },
    }));
    await page.getByTestId("s14-paste").click();
    await expect(page.getByTestId("s14-input-error")).toContainText("Paste directly");
    await expect(page.getByTestId("s14-text")).toBeFocused();
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { readText: () => new Promise((resolve) => { (window as unknown as { finish: typeof resolve }).finish = resolve; }) },
    }));
    await page.getByTestId("s14-paste").click();
    await paste(page, "editing");
    await page.evaluate((value) => (window as unknown as { finish: (s: string) => void }).finish(value), toBase58(bytes));
    await expect(page.getByTestId("s14-text")).toHaveValue("editing");
    await expect(page.getByTestId("s14-create")).toBeDisabled();
  });
});

test.describe("review is bound to a current wallet and fresh state", () => {
  test("a refresh failure blocks the old review and retry can verify it again", async ({ page }) => {
    await open(page);
    await pasteTransfer(page);
    await expect(page.getByTestId("s14-create")).toBeEnabled();
    await page.evaluate(() => window.__s14.failNow());
    await expect(page.getByTestId("s14-create")).toBeDisabled();
    await page.evaluate(() => window.__s14.recover());
    await page.getByTestId("s14-stale").getByRole("button").click();
    await expect(page.getByTestId("s14-create")).toBeEnabled();
    await page.getByTestId("s14-create-menu").focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("s14-create-approve")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s14-create-menu")).toBeFocused();
  });

  test("the two endpoints must still agree after the hold", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => {
      const bank = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
      const verified = bank.rpc.readVerified;
      bank.rpc.readVerified = async (addresses, options) => {
        const result = await verified(addresses, options);
        result.read.match = false;
        return result;
      };
    });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-stopped")).toContainText("Endpoints disagree");
    await page.mouse.up();
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
  });

  for (const source of ["paste", "companion"]) {
    for (const when of ["before hold", "mid-hold", "wallet prompt"]) {
      test(source + " account cycle " + when + " retires only the original review", async ({ page }) => {
        const companion = source === "companion";
        if (companion) {
          await openApp(page);
          await page.getByTestId("s14-create").click();
          await expect(page.getByTestId("s14-hold")).toBeEnabled();
        } else {
          await open(page);
          await review(page);
        }
        const prompt = when === "wallet prompt";
        if (prompt) await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
        if (when !== "before hold") {
          await hold(page, "s14-hold");
          if (prompt) await page.waitForFunction(() => !!(window as unknown as Controls).__sendWallet.release);
          else await expect(page.getByTestId("s14-hold")).toHaveAttribute("data-phase", "holding");
        }
        await page.evaluate(() => {
          const wallet = (window as unknown as Controls).__sendWallet;
          wallet.cycle();
          wallet.release?.();
        });
        await expect(page.getByTestId("s14-sign-stopped")).toContainText("changed");
        if (when !== "before hold") await page.mouse.up();
        if (prompt) await page.waitForFunction(() => (window as unknown as Controls).__sendWallet.responses === 1);
        await expect(page.getByTestId("s14-hold")).toHaveCount(0);
        expect(await counts(page)).toEqual({ calls: prompt ? 1 : 0, sends: 0 });
        expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.import.pending.")))).toBe(false);
        if (companion) expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });

        if (when === "before hold") {
          await page.getByTestId("s14-sign-retry").click();
          await page.getByTestId("s14-create").click();
          await expect(page.getByTestId("s14-hold")).toBeEnabled();
          await page.evaluate(() => (window as unknown as Controls).__sendWallet.unchanged());
          expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
          await hold(page, "s14-hold");
          await expect(page).toHaveURL(/\/proposals\/1$/, { timeout: 10_000 });
          await page.mouse.up();
          expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
          if (companion) expect(await siteReplies(page)).toEqual({ results: [{ status: "submitted", index: "1" }], declines: 0 });
        }
      });
    }
  }

  test("a disconnected wallet cannot broadcast its late result", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
    await page.mouse.up();
    await page.evaluate(() => (window as unknown as Controls).__sendWallet.disconnect());
    await expect(page.getByTestId("s14-sign-stopped")).toContainText("changed");
    await page.evaluate(() => (window as unknown as Controls).__sendWallet.release?.());
    await page.waitForFunction(() => (window as unknown as { __walletSigned?: number }).__walletSigned === 1);
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
  });

  test("declined, altered, corrupt, wrong-key and unsigned answers require a fresh review and hold", async ({ page }) => {
    await open(page);
    await pasteTransfer(page);
    for (const [i, next] of (["reject", "changed", "corrupt", "wrongSigner", "unsigned"] as const).entries()) {
      await page.getByTestId("s14-create").click();
      await page.evaluate((mode) => { (window as unknown as Controls).__sendWallet.next = mode; }, next);
      await hold(page, "s14-hold");
      await expect(page.getByTestId("s14-sign-stopped")).toContainText(next === "reject" ? "wallet closed" : "wallet signature");
      expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.import.pending.")))).toBe(false);
      await page.mouse.up();
      await page.getByTestId("s14-sign-retry").click();
      expect(await counts(page)).toEqual({ calls: i + 1, sends: 0 });
      await expect(page.getByTestId("s14-create")).toBeEnabled();
    }
  });

  test("reloading a pending proposal retains only public status and never resends", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => {
      const bank = [...(window as unknown as Controls).__opensquadronBanks.values()][0]!;
      bank.rpc.confirm = async () => { throw new Error("No confirmation yet."); };
    });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-pending")).toBeVisible();
    await page.mouse.up();
    await page.evaluate(() => (window as unknown as Controls).__sendWallet.cycle());
    await expect(page.getByTestId("s14-sign-pending")).toBeVisible();
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    const keys = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((key) => key.startsWith("opensquadron.import.pending.v1:"))!;
      return Object.keys(JSON.parse(localStorage.getItem(key)!)).sort();
    });
    expect(keys).toEqual(["index", "lastValidBlockHeight", "signature"]);
    await page.goto(PAGE);
    await expect(page.getByTestId("s14-recovery")).toContainText("Proposal #1");
    if (await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().isVisible()) {
      await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
      await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
      await page.getByRole("dialog").getByText("Connected").waitFor();
      await page.keyboard.press("Escape");
    }
    await page.getByTestId("s14-resume").click();
    await expect(page).toHaveURL(/\/proposals\/1$/);
    expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
  });
});

test("a member with create permission alone can never approve while creating", async ({ page }) => {
  await open(page, { case: "propose" });
  await review(page);
  await expect(page.getByTestId("s14-create-menu")).toHaveCount(0);
  await expect(page.getByTestId("s14-hold")).toHaveAccessibleName("Hold to create");
  await page.keyboard.press("Escape");
  expect(await counts(page)).toEqual({ calls: 0, sends: 0 });
});

test.describe("after a wallet prompt", () => {
  for (const issue of ["vault balance", "recipient account", "endpoint pair"] as const) {
    test(`a changed ${issue} stops a valid signature before handoff`, async ({ page }) => {
      await open(page);
      await review(page);
      await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
      await hold(page, "s14-hold");
      await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
      await page.mouse.up();
      await changeBeforeRelease(page, issue, RECIPIENT);
      await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
      if (issue === "endpoint pair") await expect(page.getByTestId("s14-sign-stopped")).toContainText("Endpoints disagree");
      expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
      expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.import.pending.")))).toBe(false);
    });
  }

  test("an unsaved recovery receipt blocks broadcast", async ({ page }) => {
    await open(page);
    await review(page);
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith("opensquadron.import.pending.")) throw new DOMException("Full", "QuotaExceededError");
        write.call(this, key, value);
      };
    });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-stopped")).toContainText("recovery receipt");
    await page.mouse.up();
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
  });

  test("a changed source transaction invalidates the open wallet result", async ({ page }) => {
    await open(page);
    await review(page);
    const dev = await bank(page);
    const edited = toBase58(transferBytes({ vault: dev.vault, to: MULTISIG, lamports: 123n }));
    await page.evaluate(() => { (window as unknown as Controls).__sendWallet.next = "delay"; });
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-wallet")).toBeVisible();
    await page.mouse.up();
    await page.getByTestId("s14-text").evaluate((el, text) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, edited);
    await expect(page.getByTestId("s14-sign-stopped")).toBeVisible();
    await page.evaluate(() => (window as unknown as Controls).__sendWallet.release?.());
    await page.waitForFunction(() => (window as unknown as { __walletSigned?: number }).__walletSigned === 1);
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
  });
});

test.describe("import receipt checks", () => {
  type Fault = "wallet" | "network" | "status" | "replacement" | "removal" | "disconnect" | "revoked" | "none";
  type State = Controls & { receiptControl: { fault: Fault; switched: boolean; reads: number; returned: boolean } };
  const saved = (page: Page) => page.evaluate(() => Object.keys(localStorage)
    .filter(key => key.startsWith("opensquadron.import.pending.v1:")).map(key => localStorage.getItem(key)));
  const reads = (page: Page) => page.evaluate(() => (window as unknown as State).receiptControl.reads);
  const again = (page: Page, fault: Fault) => page.evaluate(fault => {
    const state = (window as unknown as State).receiptControl;
    Object.assign(state, { fault, switched: false, returned: false });
  }, fault);

  async function intercept(page: Page, fault: Fault) {
    await page.evaluate(fault => {
      const w = window as unknown as State;
      const state = w.receiptControl = { fault, switched: false, reads: 0, returned: false } as State["receiptControl"];
      const original = window.fetch;
      window.fetch = async (input, init) => {
        if (String(input) === "https://test-vault-b.invalid" &&
            (state.switched || (state.fault === "wallet" && w.__sendWallet.calls > 0))) {
          const { id } = JSON.parse(String(init?.body));
          return Response.json({ jsonrpc: "2.0", id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
        }
        return original(input, init);
      };
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function(key) {
        if (state.fault === "removal" && key.startsWith("opensquadron.import.pending.")) throw new Error("Blocked removal");
        remove.call(this, key);
      };
      const bank = [...w.__opensquadronBanks.values()][0]!;
      bank.rpc.confirm = async signature => {
        state.reads++;
        if (state.fault === "network") state.switched = true;
        if (state.fault === "status") signature = "1".repeat(63) + "2";
        if (state.fault === "replacement") {
          const key = Object.keys(localStorage).find(k => k.startsWith("opensquadron.import.pending.v1:"))!;
          localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), index: "9" }));
        }
        if (state.fault === "revoked") window.__s14Site!.revoked = true;
        if (state.fault === "disconnect") await w.__sendWallet.disconnect();
        state.returned = true;
        return { signature, slot: 4_000, confirmationStatus: "confirmed", err: null };
      };
    }, fault);
  }

  test("a changed network while signing blocks the original broadcast", async ({ page }) => {
    await openApp(page);
    await page.getByTestId("s14-create").click();
    await intercept(page, "wallet");
    await hold(page, "s14-hold");
    await expect(page.getByTestId("s14-sign-stopped")).toContainText("different network");
    await page.mouse.up();
    expect(await saved(page)).toEqual([]);
    expect(await counts(page)).toEqual({ calls: 1, sends: 0 });
    expect(await reads(page)).toBe(0);
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
  });

  for (const site of [false, true]) test((site ? "site" : "paste") + " keeps the same receipt across fresh and resumed provider changes", async ({ page }) => {
    if (site) {
      await openApp(page);
      await page.getByTestId("s14-create").click();
    } else {
      await open(page);
      await review(page);
    }
    await intercept(page, "network");
    await hold(page, "s14-hold");
    await expect(page.getByTestId(site ? "s14-toast" : "s14-sign-pending")).toContainText("different network");
    await page.mouse.up();
    if (!site) await page.getByRole("button", { name: "View signature" }).click();
    await expect(page.getByTestId("s14-recovery")).toContainText("Proposal #1");
    const original = await saved(page);
    expect(original).toHaveLength(1);
    const check = page.getByTestId("s14-resume");
    await check.click();
    await expect(check).toBeEnabled();
    expect(await reads(page)).toBe(1);
    expect(await saved(page)).toEqual(original);
    // Correct the first observation and flip the same secondary during recovery.
    await again(page, "network");
    await check.click();
    await expect(check).toBeEnabled();
    expect(await reads(page)).toBe(2);
    expect(await saved(page)).toEqual(original);
    await expect(page.getByText(/different network/, { exact: false }).last()).toBeVisible();
    await again(page, "none");
    await check.click();
    await expect(page).toHaveURL(/\/proposals\/1$/);
    expect(await saved(page)).toEqual([]);
    expect(await reads(page)).toBe(3);
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    if (site) expect(await siteReplies(page)).toEqual({ results: [{ status: "pending", index: "1" }], declines: 0 });
  });

  for (const fault of ["replacement", "removal", "disconnect"] as const)
    test("mismatched status and " + fault + " keep the receipt and never report success", async ({ page }) => {
      await open(page);
      await review(page);
      await intercept(page, "status");
      await hold(page, "s14-hold");
      await expect(page.getByTestId("s14-sign-pending")).toContainText("Couldn’t verify this signature");
      await page.mouse.up();
      await page.getByRole("button", { name: "View signature" }).click();
      const original = await saved(page);
      expect(original).toHaveLength(1);
      await again(page, fault);
      await page.getByTestId("s14-resume").click();
      await page.waitForFunction(() => (window as unknown as State).receiptControl.returned);
      if (fault === "removal") await expect(page.getByText("Couldn’t clear the saved receipt.", { exact: false })).toBeVisible();
      if (fault === "disconnect") await expect(page.getByTestId("s14-keyline")).toHaveCount(0);
      if (fault === "replacement") {
        await expect(page.getByTestId("s14-recovery")).toContainText("Proposal #9");
        expect(JSON.parse((await saved(page))[0]!)).toEqual({ ...JSON.parse(original[0]!), index: "9" });
      } else expect(await saved(page)).toEqual(original);
      await expect(page.getByTestId("s14-recovery")).toBeVisible();
      await expect(page.getByTestId("s14-toast")).toHaveCount(0);
      expect(await reads(page)).toBe(2);
      expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
    });

  test("a revoked site cannot claim the late result of its submission", async ({ page }) => {
    await openApp(page);
    await page.getByTestId("s14-create").click();
    await intercept(page, "revoked");
    await hold(page, "s14-hold");
    await page.waitForFunction(() => (window as unknown as State).receiptControl.returned);
    await page.mouse.up();
    await expect(page.getByTestId("s14-sign")).toHaveCount(0);
    await expect(page.getByTestId("s14-recovery")).toContainText("Proposal #1");
    expect(await siteReplies(page)).toEqual({ results: [], declines: 0 });
    expect(await saved(page)).toHaveLength(1);
    expect(await counts(page)).toEqual({ calls: 1, sends: 1 });
  });
});
