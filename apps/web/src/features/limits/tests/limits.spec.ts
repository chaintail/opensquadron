import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "../../../data/live/tokens.ts";
import { AGENT, CONTROLLER, DIRECTOR, MULTISIG, NEW_KEY, TREASURER } from "../../members-change/tests/constants.ts";
import { openFixture } from "../../members/tests/openFixture.ts";
import { walletInit } from "../../send/check/fakeWallet.ts";
import { installTransferWallet, verifiedPayer } from "../../send/check/signingWallet.ts";
import type { WalletControl } from "../../send/check/fakeWallet.ts";

const PAGE = "/src/features/limits/tests/harness.html";

async function open(page: Page, state = "default", wallet: string | null = CONTROLLER) {
  if (wallet === "signer") await installTransferWallet(page);
  else if (wallet) await page.addInitScript(walletInit, { address: wallet });
  await openFixture(page, `${PAGE}?state=${state}`, "s31");
  if (wallet) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
  if (!["loading", "rate", "error", "mismatch"].includes(state)) await expect(page.getByTestId("s31")).toHaveAttribute("data-state", "ready");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

type TestChain = { sent: string[]; device: { multisig: string }; limits: Map<string, unknown> };
type TestWindow = { __opensquadronChange: Map<string, TestChain>; __walletSigned?: number; __sendWallet: WalletControl; failLimitRead(): void };

async function signed(page: Page) {
  return await page.evaluate(() => (window as unknown as TestWindow).__walletSigned ?? 0);
}

async function hold(page: Page) {
  const button = page.getByTestId("wc-hold");
  await expect(button).toHaveAccessibleName("Hold to create");
  await button.focus();
  await page.keyboard.down("Space");
}

/** Independently decode the submitted message with the SDK. Only create + propose are allowed. */
async function wire(page: Page) {
  await expect(page).toHaveURL(new RegExp(`/s/${MULTISIG}/proposals/1$`), { timeout: 15_000 });
  await page.keyboard.up("Space");
  const sent = await page.evaluate(() => {
    const chain = [...(window as unknown as TestWindow).__opensquadronChange.values()][0]!;
    return { transactions: chain.sent, multisig: chain.device.multisig, limits: [...chain.limits.keys()] };
  });
  expect(sent.transactions).toHaveLength(1);
  expect(await signed(page)).toBe(1);
  const tx = VersionedTransaction.deserialize(Buffer.from(sent.transactions[0]!, "base64"));
  const message = TransactionMessage.decompile(tx.message);
  expect(message.payerKey.toBase58()).toBe(await verifiedPayer(page, sent.transactions[0]!));
  expect(tx.signatures).toHaveLength(1);
  expect(tx.signatures[0]?.some((b) => b !== 0)).toBe(true);
  const instructions = message.instructions.filter((ix) => ix.programId.equals(squads.PROGRAM_ID));
  expect(instructions).toHaveLength(2);
  expect(instructions[0]!.keys[0]!.pubkey.toBase58()).toBe(sent.multisig);
  expect([...instructions[0]!.data.subarray(0, 8)]).toEqual(squads.generated.configTransactionCreateInstructionDiscriminator);
  expect([...instructions[1]!.data.subarray(0, 8)]).toEqual(squads.generated.proposalCreateInstructionDiscriminator);
  const [decoded] = squads.generated.configTransactionCreateStruct.deserialize(instructions[0]!.data);
  expect(decoded.args.actions).toHaveLength(1);
  return { action: decoded.args.actions[0]!, limits: sent.limits };
}

test("existing limits identify all exceptions, precise Unix windows and retained raw units", async ({ page }) => {
  await open(page, "rich", null);
  const main = page.getByTestId("s31");
  await expect(main).toContainText("without a vote or time lock");
  await expect(main).toContainText("every 30 days");
  await expect(main).toContainText("Recorded remaining");
  await expect(main).toContainText("825.00 USDC");
  await expect(main).toContainText("Agent can spend");
  await expect(main).toContainText("Outside this multisig");
  await expect(main).toContainText("Any address");
  await expect(main).toContainText("0.000000001 SOL");
  await expect(main).toContainText("18446744073709551615 base units");
  const summary = page.getByTestId("s31-keys-0").locator("summary");
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(main.getByText(/2,592,000 seconds/)).toBeVisible();
  for (const address of [TREASURER, DIRECTOR, VERIFIED_USDC_MINT, CONTROLLER]) {
    await expect(page.getByTestId("s31-keys-0").getByText(address, { exact: true })).toBeVisible();
  }
  await expect(page.getByTestId("s31-add")).toHaveCount(0);
  await page.getByTestId("s31-members").click();
  await expect(page.getByTestId("s12-limits-link")).toBeVisible();
  await page.getByTestId("s12-limits-link").click();
  await expect(page.getByTestId("s31")).toBeVisible();
});

test("SOL proposal requires a hold and encodes a public seed, the selected vault, two members and one recipient", async ({ page }) => {
  await open(page, "default", "signer");
  await page.getByTestId("s31-add").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("s31-vault").selectOption("1");
  await page.getByTestId("s31-amount").fill("0.000000001");
  await page.getByTestId("s31-period").selectOption("week");
  await page.getByTestId(`s31-member-${TREASURER}`).check();
  await page.getByTestId(`s31-member-${DIRECTOR}`).check();
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  await page.getByTestId("s31-destinations").fill(NEW_KEY);
  await page.getByTestId("s31-review").click();
  const sheet = page.getByTestId("wc-sign-action-0");
  for (const text of ["0.000000001 SOL", "every 7 days", "Vault 1", TREASURER, DIRECTOR, NEW_KEY]) await expect(sheet).toContainText(text);
  await expect(page.getByTestId("wc-cost")).toContainText("0.002005 SOL");
  await page.getByTestId("wc-hold").click();
  expect(await signed(page)).toBe(0);
  await hold(page);
  const { action } = await wire(page);
  expect(action.__kind).toBe("AddSpendingLimit");
  if (action.__kind !== "AddSpendingLimit") throw new Error("Missing grant");
  expect(action.vaultIndex).toBe(1);
  expect(action.mint.equals(PublicKey.default)).toBe(true);
  expect(action.createKey.equals(PublicKey.default)).toBe(false);
  expect(action.amount.toString()).toBe("1");
  expect(action.period).toBe(squads.types.Period.Week);
  expect(action.members.map((m) => m.toBase58())).toEqual([TREASURER, DIRECTOR]);
  expect(action.destinations.map((d) => d.toBase58())).toEqual([NEW_KEY]);
});

test("SPL cap verifies the mint, full u64 precision and explicit unrestricted scope", async ({ page }) => {
  await open(page, "empty", "signer");
  await expect(page.getByTestId("s31-empty")).toContainText("No spending limits");
  await page.getByTestId("s31-add").click();
  await page.getByTestId("s31-token").selectOption(VERIFIED_USDC_MINT);
  await expect(page.getByTestId("s31-precision")).toContainText("USDC · 6 decimals");
  await page.getByTestId("s31-amount").fill("18446744073709.551615");
  await expect(page.getByTestId("s31-units")).toContainText("18446744073709551615 base units");
  await page.getByTestId("s31-period").selectOption("month");
  await page.getByTestId(`s31-member-${TREASURER}`).check();
  await page.getByTestId("s31-unrestricted").check();
  await expect(page.getByRole("alert").filter({ hasText: "themselves" })).toBeVisible();
  await page.getByTestId("s31-review").click();
  const sheet = page.getByTestId("wc-sign-action-0");
  for (const text of ["18446744073709.551615 USDC", "every 30 days", "Any address", VERIFIED_USDC_MINT]) await expect(sheet).toContainText(text);
  await hold(page);
  const { action } = await wire(page);
  if (action.__kind !== "AddSpendingLimit") throw new Error("Missing grant");
  expect(action.mint.toBase58()).toBe(VERIFIED_USDC_MINT);
  expect(action.amount.toString()).toBe("18446744073709551615");
  expect(action.period).toBe(squads.types.Period.Month);
  expect(action.destinations).toEqual([]);
});

test("removal sends exactly the reviewed limit address and no other config change", async ({ page }) => {
  await open(page, "rich", "signer");
  await page.getByTestId("s31-keys-0").locator("summary").click();
  const id = await page.getByTestId("s31-keys-0").locator(".s31-key").first().innerText();
  await page.getByTestId("s31-remove-0").click();
  await expect(page.getByTestId("wc-sign-action-0")).toContainText(id);
  await hold(page);
  const { action, limits } = await wire(page);
  if (action.__kind !== "RemoveSpendingLimit") throw new Error("Missing removal");
  expect(limits).toContain(id);
  expect(action.spendingLimit.toBase58()).toBe(id);
});

test("an agent cannot create or revoke a spending limit", async ({ page }) => {
  await open(page, "default", AGENT);
  await expect(page.getByTestId("s31-reason")).toContainText("cannot propose");
  await expect(page.getByTestId("s31-add")).toHaveCount(0);
  await expect(page.getByTestId("s31-remove-0")).toHaveCount(0);
  expect(await signed(page)).toBe(0);
});

for (const [state, wallet, message] of [
  ["authority", CONTROLLER, "config authority"],
  ["non-proposer", CONTROLLER, "cannot propose"],
  ["outside", NEW_KEY, "cannot propose"],
  ["watch", null, "Watching only"],
] as const) {
  test(`read only for ${state}`, async ({ page }) => {
    if (state === "watch") await page.addInitScript((key) => localStorage.setItem("opensquadron.watch.v1", key), CONTROLLER);
    await open(page, state, wallet);
    await expect(page.getByTestId("s31-reason")).toContainText(message);
    await expect(page.getByTestId("s31-add")).toHaveCount(0);
    await expect(page.getByTestId("s31-remove-0")).toHaveCount(0);
    await expect(page.getByTestId("s31-limit-0")).toBeVisible();
  });
}

test("refresh failure keeps previously read limits visible and suspends editing", async ({ page }) => {
  await open(page);
  await expect(page.getByTestId("s31-add")).toBeVisible();
  await page.evaluate(() => (window as unknown as TestWindow).failLimitRead());
  await page.getByTestId("s31").getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("s31-error")).toContainText("Showing values from", { timeout: 10_000 });
  await expect(page.getByTestId("s31")).toHaveAttribute("data-state", "incomplete");
  await expect(page.getByTestId("s31-limit-0")).toBeVisible();
  await expect(page.getByTestId("s31-add")).toHaveCount(0);
  await expect(page.getByTestId("s31-remove-0")).toHaveCount(0);
});

for (const state of ["rate", "mismatch", "error", "loading"]) {
  test(`${state} does not masquerade as an empty limit list`, async ({ page }) => {
    await open(page, state, null);
    if (state === "loading") await expect(page.getByTestId("s31")).toContainText("Reading limits");
    else await expect(page.getByTestId("s31-error")).toBeVisible({ timeout: 10_000 });
    if (state === "rate") await expect(page.getByTestId("s31-error-retry")).toBeDisabled();
    await expect(page.getByTestId("s31-empty")).toHaveCount(0);
    await expect(page.getByTestId("s31-add")).toHaveCount(0);
  });
}

test("unknown, changed, excessive and duplicate selections fail closed", async ({ page }) => {
  await open(page);
  await page.getByTestId("s31-add").click();
  await expect(page.getByTestId(`s31-member-${AGENT}`)).toHaveCount(0);
  await page.getByTestId("s31-amount").fill("2");
  await page.getByTestId(`s31-member-${TREASURER}`).check();
  await page.getByTestId("s31-destinations").fill(NEW_KEY + "\n" + NEW_KEY);
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  await expect(page.getByTestId("s31-form")).toContainText("Each recipient address must be unique");
  await page.getByTestId("s31-unrestricted").check();
  await expect(page.getByTestId("s31-review")).toBeEnabled();
  await page.getByTestId("s31-token").selectOption("custom");
  await expect(page.getByTestId("s31-amount")).toHaveValue("");
  await expect(page.getByTestId("s31-unrestricted")).not.toBeChecked();
  await page.getByTestId("s31-custom").fill(NEW_KEY);
  await expect(page.getByTestId("s31-precision")).toContainText("Could not verify");
  await expect(page.getByTestId("s31-amount")).toBeDisabled();
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  await page.getByTestId("s31-custom").fill(VERIFIED_USDC_MINT);
  await expect(page.getByTestId("s31-precision")).toContainText("USDC · 6 decimals");
  await page.getByTestId("s31-destinations").fill(NEW_KEY);
  await page.getByTestId("s31-amount").fill("1.0000001");
  await expect(page.getByTestId("s31-units")).toContainText("6 decimal places");
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  await page.getByTestId("s31-amount").fill("1.000001");
  await expect(page.getByTestId("s31-review")).toBeEnabled();
  await page.getByTestId("s31-custom").fill(WRAPPED_SOL_MINT);
  await expect(page.getByTestId("s31-precision")).toContainText("WSOL · 9 decimals");
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  expect(await signed(page)).toBe(0);
});

test("an externally removed limit blocks a completed keyboard hold before any wallet prompt", async ({ page }) => {
  await open(page);
  await page.getByTestId("s31-remove-0").click();
  await expect(page.getByTestId("wc-cost")).toBeVisible();
  await page.evaluate(() => {
    for (const chain of (window as unknown as TestWindow).__opensquadronChange.values()) chain.limits.clear();
  });
  await hold(page);
  await expect(page.getByTestId("wc-sign-failed")).toContainText("changed");
  await page.keyboard.up("Space");
  expect(await signed(page)).toBe(0);
});

test("a changed limit during the wallet prompt invalidates the returned transaction before send", async ({ page }) => {
  await open(page, "default", "signer");
  await page.getByTestId("s31-remove-0").click();
  await page.evaluate(() => { (window as unknown as TestWindow).__sendWallet.next = "delay"; });
  await hold(page);
  await expect(page.getByTestId("wc-sign-wallet")).toBeVisible();
  await page.keyboard.up("Space");
  await page.waitForFunction(() => !!(window as unknown as TestWindow).__sendWallet.release);
  await page.evaluate(() => {
    const state = window as unknown as TestWindow;
    for (const chain of state.__opensquadronChange.values()) chain.limits.clear();
    state.__sendWallet.release!();
  });
  await expect(page.getByTestId("wc-sign-failed")).toContainText("changed");
  expect(await signed(page)).toBe(1);
  expect(await page.evaluate(() => [...(window as unknown as TestWindow).__opensquadronChange.values()].flatMap((c) => c.sent))).toEqual([]);
});

test("long raw values, vault addresses and custom mints stay inside narrowed viewports", async ({ page }) => {
  await open(page, "rich");
  if (page.viewportSize()!.width < 400) await page.setViewportSize({ width: 320, height: 730 });
  const layout = async () => {
    const clipped = await page.getByTestId("s31").evaluate((root) =>
      [...root.querySelectorAll("h1, h2, p, summary, button, a, label, select, textarea, .s31-key, .s31-choice, .s31-field")].flatMap((el) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return [];
        return r.left < 0 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1 ? [el.className] : [];
      }));
    expect(clipped).toEqual([]);
  };
  await page.getByTestId("s31-keys-0").locator("summary").click();
  await layout();
  await page.getByTestId("s31-add").click();
  await page.getByTestId("s31-token").selectOption("custom");
  await page.getByTestId("s31-custom").fill(VERIFIED_USDC_MINT);
  await expect(page.getByTestId("s31-precision")).toContainText("USDC");
  await page.getByTestId("s31-amount").fill("18446744073709.551615");
  await page.getByTestId("s31-destinations").fill(NEW_KEY);
  await layout();
});

test("a paused registered agent stays out of the direct spender list", async ({ page }) => {
  let reads = 0;
  await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
    version: 1, network: "mainnet-beta", rpcPrimary: null, rpcSecondary: null,
    serverUrl: location.origin, explorer: "solscan",
  })));
  await page.route("**/v1/squadrons/*/agent", route => {
    reads++;
    return route.fulfill({ json: { key: TREASURER, label: "Test agent", multisig: MULTISIG, state: "paused",
      mode: "rule", provider: "none", duties: ["watch"], createdAt: 123, rentLamports: "3000000", proposalsCreated: 3 } });
  });
  await open(page);
  await page.getByTestId("s31-add").click();
  await expect(page.getByTestId(`s31-member-${DIRECTOR}`)).toBeEnabled();
  await expect(page.getByTestId(`s31-member-${TREASURER}`)).toHaveCount(0);
  expect(reads).toBeGreaterThan(0);
  await expect(page.getByTestId(`s31-member-${AGENT}`)).toHaveCount(0);
  await expect(page.getByTestId("s31-member-note")).toContainText("agents");
  await page.getByTestId("s31-amount").fill("0.001");
  await page.getByTestId(`s31-member-${DIRECTOR}`).check();
  await page.getByTestId("s31-destinations").fill(NEW_KEY);
  await expect(page.getByTestId("s31-review")).toBeEnabled();
  expect(await signed(page)).toBe(0);
});

test("an offline directory requires explicit controller checks and allows revocation", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
    version: 1, network: "mainnet-beta", serverUrl: location.origin,
  })));
  await page.route("**/v1/squadrons/*/agent", route => route.fulfill({ status: 502, json: {} }));
  await open(page);
  await expect(page.getByTestId("s31-remove-0")).toBeEnabled();
  await page.getByTestId("s31-add").click();
  await page.getByTestId("s31-amount").fill("0.01");
  await page.getByTestId("s31-destinations").fill(NEW_KEY);
  await page.getByTestId(`s31-member-${DIRECTOR}`).check();
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  await page.getByRole("button", { name: "I verified who controls this key" }).click();
  await expect(page.getByTestId("s31-review")).toBeEnabled();
  await page.getByTestId(`s31-member-${TREASURER}`).check();
  await expect(page.getByTestId("s31-review")).toBeDisabled();
  await expect(page.getByRole("button", { name: "I verified who controls these keys" })).toBeVisible();
  expect(await signed(page)).toBe(0);
});
