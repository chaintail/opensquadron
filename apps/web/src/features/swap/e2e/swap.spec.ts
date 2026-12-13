import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { generated } from "@sqds/multisig";
import { TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { decompileStoredMessage } from "@opensquadron/decode";
import { decodeSwapDetails, JUPITER_AGGREGATOR_PROGRAM_ID, USDC_MINT, WSOL_MINT } from "@opensquadron/swap";
import { SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import { openFixture } from "../../members/tests/openFixture.ts";
import { draftPath } from "@opensquadron/contracts/agentic";
import { installTransferWallet, verifiedPayer } from "../../send/check/signingWallet.ts";
import type { WalletControl } from "../../send/check/fakeWallet.ts";
import { walletInit } from "../../send/check/fakeWallet.ts";
import { CREATOR, fixture } from "./fixture.ts";
import { packet } from "./siteFixture.ts";
import { pendingKey } from "../submission.ts";

declare global {
  interface Window {
    swapFixture: ReturnType<typeof fixture>["state"];
    __walletSigned?: number;
    changeFunding: (amount: string, notify?: boolean) => void;
  }
}

const shots = process.env.SWAP_SHOTS;

async function open(page: Page, which = "default", connect = true, theme = "day") {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  page.on("pageerror", error => console.error("Browser error", error.message));
  if (which === "signed") await installTransferWallet(page);
  else if (connect) await page.addInitScript(walletInit, { address: CREATOR, refuse: which.startsWith("account-") });
  await openFixture(page, `/src/features/swap/e2e/harness.html?case=${which}&theme=${theme}`, "swap");
  await expect(page.getByRole("textbox", { name: "You sell" })).toBeVisible();
  if (connect) await connectMember(page);
}

async function connectMember(page: Page) {
  await page.getByRole("button", { name: "Connect wallet", exact: true }).last().click();
  await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
  await page.getByRole("dialog").getByText("Connected").waitFor();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog[open]")).toHaveCount(0);
}

async function amount(page: Page) {
  await page.getByRole("textbox", { name: "You sell" }).fill("2");
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.03456384 SOL");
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

const walletCounts = (page: Page) => page.evaluate(() => {
  const { calls, responses } = (window as unknown as { __sendWallet: WalletControl }).__sendWallet;
  return { calls, responses, sent: window.swapFixture.sent };
});

async function siteReview(page: Page) {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  const { request: { multisig, transaction, vaultIndex, vaultAddress } } = await packet({ routed: true });
  await installTransferWallet(page);
  await page.addInitScript(request => {
    window.__s14Site = { request, mismatch: false, results: [], declines: 0 };
    localStorage.setItem("opensquadron.wallet.v1", JSON.stringify("Solflare"));
  }, { multisig, transaction, vaultIndex, vaultAddress, origin: "https://request.example" });
  await openFixture(page, "/src/features/import/check/harness.html?case=app-swap", "site-swap");
  await page.getByRole("button", { name: "Check route" }).click();
  await page.getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("swap-review")).toContainText("https://request.example");
}

for (const source of ["swap", "site swap"] as const) {
  test("wallet cycle retires a held " + source + " until a new review", async ({ page }) => {
    if (source === "site swap") await siteReview(page);
    else { await open(page, "signed"); await review(page); }
    const button = page.getByTestId("swap-hold");
    await expect(button).toBeEnabled();
    await button.focus();
    await page.keyboard.down("Space");
    try {
      await page.evaluate(() => (window as unknown as { __sendWallet: WalletControl }).__sendWallet.cycle());
      await expect(button).toHaveCount(0);
    } finally { await page.keyboard.up("Space"); }
    await expect(page.getByTestId("swap-review").getByRole("alert")).toContainText("wallet changed");
    await noHandoff(page);
    if (source === "site swap") expect(await page.evaluate(() => window.__s14Site!.results)).toEqual([]);
    await page.getByRole("button", { name: "Back to swap" }).press("Enter");
    await expect(page.getByTestId("swap-review")).toHaveCount(0);
    const reopen = page.getByRole("button", { name: "Review proposal" });
    await expect(reopen).toBeEnabled();
    await reopen.press("Enter");
    await expect(button).toBeEnabled();
    await page.evaluate(() => (window as unknown as { __sendWallet: WalletControl }).__sendWallet.unchanged());
    await hold(page);
    await expect(page).toHaveURL(/\/proposals\/1$/);
    expect(await walletCounts(page)).toEqual({ calls: 1, responses: 1, sent: 1 });
    if (source === "site swap") expect(await page.evaluate(() => window.__s14Site!.results)).toEqual([{ status: "submitted", index: "1" }]);
  });
}

for (const stage of ["initial recheck", "wallet prompt", "final recheck"] as const) {
  test("wallet cycle during " + stage + " blocks release", async ({ page }) => {
    await open(page, "signed");
    await review(page);
    await page.evaluate(stage => {
      const wallet = (window as unknown as { __sendWallet: WalletControl }).__sendWallet;
      if (stage === "wallet prompt") wallet.next = "delay";
      else window.swapFixture.onRead = request => {
        if (request === "quote" && window.swapFixture.quotes === (stage === "initial recheck" ? 2 : 3)) wallet.cycle();
      };
    }, stage);
    await hold(page);
    if (stage === "wallet prompt") {
      await page.waitForFunction(() => !!(window as unknown as { __sendWallet: WalletControl }).__sendWallet.release);
      await page.evaluate(() => {
        const wallet = (window as unknown as { __sendWallet: WalletControl }).__sendWallet;
        wallet.cycle();
        wallet.release!();
      });
    }
    await page.waitForFunction(() => window.swapFixture.sent || document.querySelector('[data-testid="swap-review"] [role=alert]'));
    const count = stage === "initial recheck" ? 0 : 1;
    expect(await walletCounts(page)).toEqual({ calls: count, responses: count, sent: 0 });
    await expect(page.getByTestId("swap-review").getByRole("alert")).toContainText("wallet changed");
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("opensquadron.swap.pending.")))).toEqual([]);
  });
}

test("wallet cycle after submission keeps an uncertain receipt for read-only recovery", async ({ page }) => {
  await open(page, "signed");
  await review(page);
  await page.evaluate(() => {
    window.swapFixture.splitStatus = true;
    window.swapFixture.onRead = request => {
      if (request === "status" && window.swapFixture.statusReads === 1)
        (window as unknown as { __sendWallet: WalletControl }).__sendWallet.cycle();
    };
  });
  await hold(page);
  await expect(page.getByTestId("swap-review")).toHaveCount(0);
  await expect(page.getByText("Proposal #1 is awaiting confirmation.")).toBeVisible();
  expect(await walletCounts(page)).toEqual({ calls: 1, responses: 1, sent: 1 });
  await page.evaluate(() => { window.swapFixture.splitStatus = false; });
  await page.getByRole("button", { name: "Check status" }).press("Enter");
  await expect(page).toHaveURL(/\/proposals\/1$/);
  expect(await walletCounts(page)).toEqual({ calls: 1, responses: 1, sent: 1 });
});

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
  await checkSwapBytes(page);
  await page.getByTestId("swap-hold").click();
  await noHandoff(page);
  await hold(page);
  // The existing fixture wallet returns zero signatures. Never relax production verification for tests.
  await expect(page.getByRole("alert")).toContainText("invalid signature");
  expect(await page.evaluate(() => [window.__walletSigned, window.swapFixture.sent])).toEqual([1, 0]);
});

// Independent decode of the actual simulated Squads proposal bytes, outside the app's review.
async function checkSwapBytes(page: Page, limit = 50, floor = "0.03456384") {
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
  expect(decoded?.sourceAccount).toBe(f.source);
  expect(decoded?.action.sellAmount).toBe("2");
  expect(decoded?.slippageBps).toBe(limit);
  expect(decoded?.action.minBuyAmount).toBe(floor);
}

test("standard proposal can be reviewed, decoded and dismissed without a handoff", async ({ page }) => {
  await open(page);
  await review(page);
  await expect(page.getByTestId("swap-hold")).toBeEnabled();
  await checkSwapBytes(page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("swap-review")).toHaveCount(0);
  await noHandoff(page);
});

test("paired associated source limits the picker, amount, simulated proposal and review", async ({ page }, info) => {
  await open(page, "account-pinned", true, info.project.name === "phone" ? "night" : "day");
  const input = page.getByRole("textbox", { name: "You sell" });
  const breakdown = page.getByTestId("swap-source-breakdown");
  const summary = "12 USDC total. 4 USDC in the associated account. 8 USDC held separately.";
  const { source } = fixture();
  await expect(page.getByText("Available 4 USDC", { exact: true })).toBeVisible();
  await expect(breakdown).toContainText(summary);
  await expect(breakdown.locator("bdi")).toHaveText(source);
  expect(await breakdown.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await input.fill("4.000001");
  await expect(page.getByRole("alert")).toContainText("exceeds the associated account balance");
  await expect(page.getByRole("button", { name: "Review proposal" })).toBeDisabled();
  for (const [name, text] of [["25%", "1"], ["Max", "4"], ["50%", "2"]] as const) {
    await page.getByRole("button", { name, exact: true }).press("Enter");
    await expect(input).toHaveValue(text);
  }
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.03456384 SOL");
  expect(await page.evaluate(() => window.swapFixture.requestedAmount)).toBe("2000000");
  await page.getByRole("button", { name: "Review proposal" }).press("Enter");
  await expect(page.getByTestId("swap-hold")).toBeEnabled();
  const reviewing = page.getByTestId("swap-review-source");
  await expect(reviewing).toContainText(summary);
  await expect(reviewing.locator("bdi")).toHaveText(source);
  expect(await reviewing.evaluate(el => el.scrollWidth <= el.clientWidth &&
    el.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await checkSwapBytes(page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("swap-review")).toHaveCount(0);
  await expect(input).toHaveValue("2");
  await noHandoff(page);
});

test("paired associated source is cleared on an explicit vault change and picker switch", async ({ page }) => {
  await open(page, "account-pinned", false);
  await amount(page);
  await page.getByLabel("From vault").selectOption("1");
  await expect(page.getByLabel("Sell asset")).toHaveValue(USDC_MINT);
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  await expect(page.getByTestId("swap-minimum")).toHaveCount(0);
  await expect(page.getByTestId("swap-source-breakdown")).toHaveCount(0);
  await page.getByRole("button", { name: "Max", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("3000");
  await page.getByLabel("From vault").selectOption("0");
  await page.getByLabel("Sell asset").selectOption(USDC_MINT);
  await expect(page.getByTestId("swap-source-breakdown")).toContainText(fixture().source);
  await page.getByRole("button", { name: "Switch assets" }).click();
  await expect(page.getByLabel("Sell asset")).toHaveValue("SOL");
  await expect(page.getByTestId("swap-source-breakdown")).toHaveCount(0);
  await noHandoff(page);
});

test("paired associated source rejects stale balances during review even if later restored", async ({ page }) => {
  await open(page, "account-split");
  await review(page);
  await expect(page.getByTestId("swap-hold")).toBeEnabled();
  await page.evaluate(() => window.changeFunding("3000000"));
  await expect(page.getByTestId("swap-source-breakdown")).toContainText("3 USDC in the associated account");
  await expect(page.getByTestId("swap-review").getByRole("alert")).toContainText("changed");
  await expect(page.getByTestId("swap-hold")).toHaveCount(0);
  await page.evaluate(() => window.changeFunding("4000000"));
  await expect(page.getByTestId("swap-source-breakdown")).toContainText("4 USDC in the associated account");
  await expect(page.getByTestId("swap-hold")).toHaveCount(0);
  await page.getByRole("button", { name: "Back to swap" }).click();
  await expect(page.getByTestId("swap-review")).toHaveCount(0);
  await noHandoff(page);
});

test("paired associated source differs on the independent device read before hold", async ({ page }) => {
  await open(page, "account-split");
  await amount(page);
  await page.evaluate(() => { window.swapFixture.sourceChanged = true; });
  await page.getByRole("button", { name: "Review proposal" }).click();
  await expect(page.getByTestId("swap-review").getByRole("alert")).toContainText("balance differs");
  await expect(page.getByTestId("swap-hold")).toHaveCount(0);
  await noHandoff(page);
});

test("one added raw unit after a split review blocks the hold before any wallet request or write", async ({ page }) => {
  await open(page, "account-pinned");
  await review(page);
  await expect(page.getByTestId("swap-hold")).toBeEnabled();
  const key = pendingKey(fixture().multisig, CREATOR);
  const before = await page.evaluate(() => window.swapFixture.fullReads);
  await page.evaluate(() => { window.swapFixture.sourceChanged = true; });
  await hold(page);
  await expect(page.getByTestId("swap-review").getByRole("alert")).toContainText("balance differs");
  expect(await page.evaluate(() => window.swapFixture.fullReads)).toBeGreaterThan(before);
  expect(await page.evaluate(key => [
    (window as unknown as { __sendWallet: WalletControl }).__sendWallet.calls,
    window.swapFixture.wire, localStorage.getItem(key),
  ], key)).toEqual([0, "", null]);
  await noHandoff(page);
});

test("paired associated source refuses mismatched or incomplete pins before quoting", async ({ page }) => {
  const { source, multisig } = fixture();
  const base = `vault=0&from=${USDC_MINT}&source=${source}&network=mainnet-beta`;
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  for (const query of [base.replace(source, multisig), base + "&source=" + source, base.replace("mainnet-beta", "devnet"),
    base.replace("&network=mainnet-beta", ""), base.replace("vault=0", "vault=1")]) {
    await openFixture(page, "/src/features/swap/e2e/harness.html?case=account-split&selection=" + encodeURIComponent(query), "swap");
    await expect(page.getByTestId("swap-selection-error")).toContainText(/associated account|more than one/);
    await expect(page.getByRole("textbox", { name: "You sell" })).toHaveCount(0);
    expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
    await noHandoff(page);
  }
});

for (const [kind, reason] of [
  ["separate", "held separately"], ["empty", "empty"], ["frozen", "frozen"], ["unsupported", "support"],
  ["no-proof", "verify"], ["forged", "verify"], ["owner", "verify"],
] as const) {
  test("paired associated source blocks " + kind + " holdings before a quote", async ({ page }) => {
    await open(page, "account-" + kind, false);
    await expect(page.getByRole("alert")).toContainText(reason);
    await expect(page.getByRole("button", { name: "Max", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Refresh balances" })).toBeEnabled();
    await page.getByRole("textbox", { name: "You sell" }).fill("1");
    await expect(page.getByRole("alert")).toContainText(reason);
    await expect(page.getByTestId("swap-minimum")).toHaveCount(0);
    expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
    await noHandoff(page);
  });
}

test("paired associated source can be refreshed after an empty account is funded", async ({ page }) => {
  await open(page, "account-empty", false);
  await expect(page.getByRole("button", { name: "Max", exact: true })).toBeDisabled();
  await page.evaluate(() => window.changeFunding("4000000", false));
  await page.getByRole("button", { name: "Refresh balances" }).press("Enter");
  await expect(page.getByTestId("swap-source-breakdown")).toContainText("4 USDC in the associated account");
  await page.getByRole("button", { name: "Max", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("4");
  await noHandoff(page);
});

test("paired associated source evidence rejects duplicate keys before showing a form", async ({ page }) => {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  await openFixture(page, "/src/features/swap/e2e/harness.html?case=account-duplicate", "swap");
  await expect(page.getByTestId("swap").getByRole("alert")).toContainText("Could not verify this vault", { timeout: 20_000 });
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveCount(0);
  expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
  await noHandoff(page);
});

test("changing the amount clears a quote, vault and flip controls reset the form", async ({ page }) => {
  await open(page, "default", false);
  await amount(page);
  await page.getByRole("radio", { name: "1.00%", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.034390152 SOL");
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
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.03456384 SOL");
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

test("an ephemeral member signs exactly the reviewed proposal and the local bank confirms it once", async ({ page }) => {
  await open(page, "signed");
  await review(page);
  await expect(page.getByTestId("swap-review")).toContainText("Only on-chain checks");
  const original = await page.evaluate(() => window.swapFixture.outer);
  await hold(page);
  await expect(page).toHaveURL(/\/proposals\/1$/);
  const state = await page.evaluate(() => window.swapFixture);
  expect(state.sent).toBe(1);
  expect(state.statusReads).toBeGreaterThan(0);
  expect(state.genesis).toBeGreaterThanOrEqual(4);
  expect(state.quotes).toBeGreaterThanOrEqual(3);
  expect(state.inner).toBeGreaterThanOrEqual(3);
  const payer = await verifiedPayer(page, state.wire);
  const tx = VersionedTransaction.deserialize(Buffer.from(original, "base64"));
  expect(tx.message.staticAccountKeys[0]!.toBase58()).toBe(payer);
  expect(tx.signatures).toHaveLength(1);
  expect(VersionedTransaction.deserialize(Buffer.from(state.wire, "base64")).message.serialize()).toEqual(tx.message.serialize());
  const calls = TransactionMessage.decompile(tx.message).instructions.filter(i => i.programId.toBase58() === SQUADS_PROGRAM_ID);
  expect(calls).toHaveLength(2);
  const [{ args }] = generated.vaultTransactionCreateStruct.deserialize(calls[0]!.data);
  const inner = decompileStoredMessage(Uint8Array.from(args.transactionMessage), { encoding: "compact" });
  const sample = fixture();
  const action = decodeSwapDetails(inner[1]!, { tokenAccounts: new Map([
    [sample.source, { mint: USDC_MINT, decimals: 6 }], [sample.destination, { mint: WSOL_MINT, decimals: 9 }],
  ]) });
  expect([action?.user, action?.inAmountRaw, action?.minBuyAmountRaw]).toEqual([sample.vault, "2000000", "34563840"]);
  expect([...calls[1]!.data.slice(0, 8)]).toEqual(generated.proposalCreateInstructionDiscriminator);
});

for (const issue of ["drift", "moved", "changedInstruction", "wrongGenesis"] as const) {
  test("a valid delayed wallet response is never sent after " + issue, async ({ page }) => {
    await open(page, "signed");
    await review(page);
    await page.evaluate(() => { (window as unknown as { __sendWallet: WalletControl }).__sendWallet.next = "delay"; });
    await hold(page);
    await page.waitForFunction(() => !!(window as unknown as { __sendWallet: WalletControl }).__sendWallet.release);
    await page.evaluate(issue => {
      window.swapFixture[issue] = true;
      (window as unknown as { __sendWallet: WalletControl }).__sendWallet.release!();
    }, issue);
    await expect(page.getByTestId("swap-review").getByRole("alert")).toContainText(/matches|changed|network/);
    expect(await page.evaluate(() => [window.__walletSigned, window.swapFixture.sent])).toEqual([1, 0]);
  });
}

function draftFragment(amount = "2.00", bps: number | null = 50, expiresAt = Date.now() + 120_000) {
  const { multisig } = fixture();
  const path = draftPath(multisig, { tool: "draft_swap", args: {
    multisig, vaultIndex: 0, sellMint: USDC_MINT, buyMint: "SOL", sellAmount: amount, maxSlippageBps: bps ?? undefined,
  } });
  return "#" + path.split("#")[1] + "&expiresAt=" + expiresAt;
}

function limitText(bps: number) {
  return Math.trunc(bps / 100) + "." + String(bps % 100).padStart(2, "0") + "%";
}

function expectedMinimum(bps: number) {
  const raw = 34_737_528n * BigInt(10_000 - bps) / 10_000n;
  return "0." + raw.toString().padStart(9, "0").replace(/0+$/, "");
}

async function previewDraft(page: Page, limit: number | null) {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  await page.addInitScript(walletInit, { address: CREATOR, refuse: true });
  await openFixture(page, "/src/features/swap/e2e/harness.html" + draftFragment("2", limit), "swap-draft");
  const preview = page.getByTestId("swap-draft");
  await expect(preview.getByText(limitText(limit ?? 50) + (limit === null ? " (default)" : ""), { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
}

async function applyDraft(page: Page) {
  await page.getByRole("button", { name: "Use these details" }).press("Enter");
  await expect(page).toHaveURL(/\/swap$/);
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("2");
}

async function selectedLimit(page: Page, bps: number) {
  const selected = page.getByRole("radio", { checked: true });
  await expect(selected).toHaveValue(String(bps));
  const preset = [10, 50, 100, 200].includes(bps);
  await expect(selected).toHaveAccessibleName((preset ? "" : "Draft · ") + limitText(bps));
  await expect(page.locator(".swap-slippage input:checked + span")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function checkDraftReview(page: Page, bps: number) {
  const minimum = expectedMinimum(bps);
  await expect(page.getByTestId("swap-minimum")).toHaveText(minimum + " SOL");
  const review = page.getByRole("button", { name: "Review proposal" });
  await expect(review).toBeEnabled();
  await review.press("Enter");
  const dialog = page.getByTestId("swap-review");
  await expect(dialog.locator(".swap-floor")).toHaveText(minimum + " SOL");
  await expect(dialog.getByText(limitText(bps), { exact: true }).first()).toBeVisible();
  await checkSwapBytes(page, bps, minimum);
  await noHandoff(page);
}

for (const requested of [null, 0, 1, 10, 40, 45, 50, 51, 100, 150, 199, 200]) {
  test("draft limit " + (requested ?? "omitted") + " reaches the actual fresh proposal unchanged", async ({ page }) => {
    const bps = requested ?? 50;
    await previewDraft(page, requested);
    await applyDraft(page);
    await selectedLimit(page, bps);
    await connectMember(page);
    await checkDraftReview(page, bps);
    const values = await page.evaluate(() => window.swapFixture.requestedLimits);
    expect([...new Set(values)]).toEqual([String(bps)]);
  });
}

test("a draft keeps only explicit choices across refresh, review, pair changes and a clean exit", async ({ page }) => {
  await previewDraft(page, 45);
  await applyDraft(page);
  await connectMember(page);
  await checkDraftReview(page, 45);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("swap-review")).toHaveCount(0);
  await selectedLimit(page, 45);
  await expect.poll(() => page.evaluate(() => window.swapFixture.quotes)).toBeGreaterThan(1);
  await checkDraftReview(page, 45);
  await page.keyboard.press("Escape");
  await page.getByRole("radio", { name: "1.00%", exact: true }).press("Space");
  await selectedLimit(page, 100);
  await checkDraftReview(page, 100);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Switch assets" }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  await selectedLimit(page, 100);
  await page.getByRole("radio", { name: "Draft · 0.45%" }).press("Space");
  await page.getByRole("button", { name: "Switch assets" }).click();
  await selectedLimit(page, 45);
  await page.getByRole("textbox", { name: "You sell" }).fill("2");
  await checkDraftReview(page, 45);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Start fresh" }).click();
  await expect(page.getByRole("radio")).toHaveCount(4);
  await selectedLimit(page, 50);
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  await expect(page.getByTestId("swap-minimum")).toHaveCount(0);
  await noHandoff(page);
});

test("when a provider refuses a zero draft limit, retry stays at zero", async ({ page }) => {
  await previewDraft(page, 0);
  await page.evaluate(() => { window.swapFixture.rejectLimit = 0; });
  await applyDraft(page);
  await selectedLimit(page, 0);
  const unavailable = page.getByText("No quote for this pair, amount and slippage limit.");
  await expect(unavailable).toBeVisible();
  await page.getByRole("button", { name: "Refresh quote" }).click();
  await expect.poll(() => page.evaluate(() => window.swapFixture.requestedLimits)).toEqual(["0", "0"]);
  await expect(unavailable).toBeVisible();
  await expect(page.getByTestId("swap-minimum")).toHaveCount(0);
  await selectedLimit(page, 0);
  await noHandoff(page);
});

test("a changed but supported draft cannot be adopted under the earlier review", async ({ page }) => {
  await previewDraft(page, 45);
  await page.evaluate(hash => history.replaceState(null, "", hash), draftFragment("2", 50));
  await page.getByRole("button", { name: "Use these details" }).press("Enter");
  await expect(page.getByTestId("swap-draft").getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
  await noHandoff(page);
});

test("a draft expiring between the visible preview and adoption never starts a quote", async ({ page }) => {
  await previewDraft(page, 45);
  await page.getByRole("button", { name: "Use these details" }).evaluate(button => {
    const now = Date.now;
    const expiry = Number(new URLSearchParams(location.hash.slice(1)).get("expiresAt"));
    Date.now = () => expiry;
    try { (button as HTMLButtonElement).click(); } finally { Date.now = now; }
  });
  await expect(page.getByTestId("swap-draft").getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
  await noHandoff(page);
});

test("review, apply and edit a draft without exposing its terms in a query or initiating signing", async ({ page }) => {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  await openFixture(page, "/src/features/swap/e2e/harness.html" + draftFragment("2.00", 100), "swap-draft");
  const draft = page.getByTestId("swap-draft");
  await expect(draft).toContainText("2.00 USDC");
  await expect(draft).toContainText(USDC_MINT);
  await expect(draft).toContainText(fixture().vault);
  await expect(draft).toContainText("1.00%");
  expect(new URL(page.url()).search).toBe("");
  expect(await page.evaluate(() => [window.swapFixture.quotes, document.documentElement.scrollWidth <= innerWidth])).toEqual([0, true]);
  await page.getByRole("button", { name: "Use these details" }).click();
  await expect(page).toHaveURL(/\/swap$/);
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("2.00");
  await expect(page.getByRole("radio", { name: "1.00%", exact: true })).toBeChecked();
  await expect(page.getByTestId("swap-minimum")).toHaveText("0.034390152 SOL");
  await page.getByRole("textbox", { name: "You sell" }).fill("1.1");
  await page.getByRole("button", { name: "Start fresh" }).click();
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("");
  await noHandoff(page);
});

test("draft preview refuses stale, ambiguous, imprecise or unrepresentable input before quoting", async ({ page }) => {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  const fields = new URLSearchParams(draftFragment("2", 45).slice(1));
  const corrupt = (value: string) => {
    const json = Buffer.from(fields.get("d")!, "base64url").toString().replace('"maxSlippageBps":45', '"maxSlippageBps":' + value);
    return "#d=" + Buffer.from(json).toString("base64url") + "&expiresAt=" + fields.get("expiresAt");
  };
  for (const suffix of [
    draftFragment("2", 50, Date.now() - 1), draftFragment("2.0000001"), draftFragment("1", 201),
    draftFragment("1", 500), draftFragment("1", -1), "#d=not_a_draft&expiresAt=" + (Date.now() + 120_000),
    corrupt("45.5"), corrupt('"45"'), corrupt("null"), corrupt('45,"maxSlippageBps":50'),
    "?selection=vault%3D0" + draftFragment(), draftFragment() + "&expiresAt=1",
  ]) {
    await openFixture(page, "/src/features/swap/e2e/harness.html" + suffix, "swap-draft");
    await expect(page.getByTestId("swap-draft").getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: "Use these details" })).toHaveCount(0);
    expect(await page.evaluate(() => window.swapFixture.quotes)).toBe(0);
    await noHandoff(page);
  }
});

const savedSwap = { signature: "1".repeat(63) + "2", index: "1", lastValidBlockHeight: 100 };

async function otherTab(page: Page, receipt: string) {
  const key = pendingKey(fixture().multisig, CREATOR);
  await page.evaluate(({ key, receipt }) => {
    localStorage.setItem(key, receipt);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, { key, receipt });
  return key;
}

test("a provider on another network leaves a cross-tab receipt available for a later check", async ({ page }) => {
  await open(page);
  const raw = JSON.stringify(savedSwap);
  await page.evaluate(() => { window.swapFixture.wrongGenesis = true; });
  const key = await otherTab(page, raw);
  const check = page.getByRole("button", { name: "Check status" });
  await check.click();
  await expect(page.getByText(/provider is on a different network/)).toBeVisible();
  expect(await page.evaluate(k => [window.swapFixture.statusReads, localStorage.getItem(k)], key)).toEqual([0, raw]);
  await noHandoff(page);
  await page.evaluate(signature => {
    Object.assign(window.swapFixture, { wrongGenesis: false, signature });
  }, savedSwap.signature);
  await check.click();
  await expect(page).toHaveURL(/\/proposals\/1$/);
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
  await noHandoff(page);
});

test("an unreadable swap receipt stays intact and blocks another review", async ({ page, context }) => {
  await open(page);
  await amount(page);
  const action = page.getByRole("button", { name: "Review proposal" });
  await expect(action).toBeVisible();
  const key = await otherTab(page, "{");
  const { multisig, vault } = fixture();
  const other = pendingKey(multisig, vault);
  const raw = JSON.stringify(savedSwap);
  await page.evaluate(({ key, other, raw }) => {
    localStorage.setItem(other, raw);
    sessionStorage.setItem(key, raw);
  }, { key, other, raw });
  const group = page.getByTestId("swap-recovery-error");
  await expect(group).toContainText("unreadable swap receipt");
  await expect(group).not.toContainText(/clear|reset|erase/i);
  const link = group.getByRole("link", { name: "Open proposals in a new tab" });
  const path = "/s/" + multisig + "/proposals?tab=active";
  await expect(link).toHaveAttribute("href", path);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  const url = new URL(path, page.url()).href;
  await context.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Proposal list</title>" }));
  const opened = page.waitForEvent("popup");
  await link.focus();
  await page.keyboard.press("Enter");
  const tab = await opened;
  await expect(tab).toHaveURL(url);
  expect(await tab.evaluate(key => [window.opener, document.referrer, sessionStorage.getItem(key)], key)).toEqual([null, "", null]);
  await tab.close();
  await group.getByRole("button", { name: "Read receipt again" }).click();
  await expect(group).toBeVisible();
  await expect(action).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "You sell" })).toHaveValue("2");
  expect(await page.evaluate(({ key, other }) => [
    localStorage.getItem(key), localStorage.getItem(other), sessionStorage.getItem(key),
    window.swapFixture.statusReads, (window as unknown as { __sendWallet: WalletControl }).__sendWallet.calls,
    document.documentElement.scrollWidth <= innerWidth,
  ], { key, other })).toEqual(["{", raw, raw, 0, 0, true]);
  await noHandoff(page);
});

for (const fault of ["dropped", "quota"] as const) {
  test("a " + fault + " write after wallet return blocks broadcast", async ({ page }) => {
    await open(page, "signed");
    await review(page);
    await page.evaluate(fault => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (!key.startsWith("opensquadron.swap.pending.v1.")) return save.call(this, key, value);
        if (fault === "quota") throw new DOMException("Full", "QuotaExceededError");
      };
    }, fault);
    await hold(page);
    await expect(page.getByTestId("swap-review")).toContainText("Couldn’t save the swap receipt");
    expect(await page.evaluate(() => [window.swapFixture.sent, window.swapFixture.statusReads, window.swapFixture.wire])).toEqual([0, 0, ""]);
  });
}
