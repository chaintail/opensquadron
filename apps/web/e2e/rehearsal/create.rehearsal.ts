/**
 * Opt in with OSQ_REHEARSAL_MODE=testkit and e2e/rehearsal/playwright.create.config.ts.
 * The production app gets only public settings and an injected disposable Wallet Standard adapter.
 */
import { expect, test, type Browser, type Page } from "@playwright/test";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { BOOK_KEY, LEGACY_BOOK_KEY, bookKey } from "../../src/features/squadrons/storedBook.ts";
import { assertNoHorizontalOverflow, holdToConfirm } from "../support/page.ts";
import { attachEd25519Wallet } from "../support/wallet.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { assertLedger, isolate, prepare, sol, supplyMarketAccounts, type Creation, type Journal } from "./creationLedger.ts";

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
const read = (page: Page, key: string) => page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? "null"), key);

async function start(page: Page, c: Creation) {
  await page.clock.install({ time: Number(c.chain.svm.getClock().unixTimestamp) * 1000 });
  const wallet = await attachEd25519Wallet(page, c.founder, { name: "Founder", autoConnect: false });
  await page.goto("/");
  await page.getByTestId("landing-create").click();
  const stop = page.getByTestId("s04-stop");
  await expect(stop).toContainText("Connect a wallet to create a squadron.");
  await expect(page.getByTestId("s04-create")).toHaveCount(0);
  await stop.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Founder/ }).click();
  const connected = page.getByRole("dialog", { name: "Connected" });
  await connected.getByRole("button", { name: "Close" }).click();
  await expect(connected).toBeHidden();
  await expect(page.getByTestId("s04-member-1")).toContainText(c.members[0]);
  await expect(page.getByTestId("s04-fee")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("s04-fee")).toContainText(sol(c.charge));
  expect(await read(page, c.receiptKey)).toBeNull();
  expect((await read(page, BOOK_KEY))?.added ?? []).toEqual([]);
  return wallet;
}

async function form(page: Page, c: Creation) {
  await page.getByTestId("s04-name").fill(c.label);
  const second = page.getByTestId("s04-member-2-address");
  await second.fill(c.members[0]);
  await expect(page.getByTestId("s04-member-2")).toContainText("That key is already a member.");
  await expect(page.getByTestId("s04-create")).toBeDisabled();
  await second.fill(c.members[1]);
  await expect(page.getByTestId("s04-threshold-value")).toHaveText("2 of 2");
  await page.getByTestId("s04-add-member").click();
  await page.getByTestId("s04-member-3-address").fill(c.members[2]);
  for (const role of ["propose", "execute"]) {
    const button = page.getByTestId(`s04-member-2-${role}`);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "false");
  }
  await expect(page.getByTestId("s04-member-2-vote")).toHaveAttribute("aria-pressed", "true");
  if (c.members[3]) {
    await page.getByTestId("s04-add-member").click();
    await page.getByTestId("s04-member-4-address").fill(c.members[3]);
    await expect(page.getByTestId("s04-threshold-value")).toHaveText("3 of 4");
    await page.getByTestId("s04-member-4-vote").click();
    await page.getByTestId("s04-member-4-execute").click();
    await expect(page.getByTestId("s04-threshold-value")).toHaveText("2 of 3");
  }
  await page.getByTestId("s04-threshold-less").click();
  await expect(page.getByTestId("s04-health-h2")).toHaveAttribute("data-mark", "stop");
  await page.getByTestId("s04-threshold-more").click();
  await expect(page.getByTestId("s04-health-h2")).toHaveAttribute("data-mark", "pass");
  await expect(page.getByTestId("s04-threshold-value")).toHaveText("2 of 3");
  await page.getByTestId("s04-timelock-86400").click();
  await page.getByTestId("s04-timelock-3600").click();
  await expect(page.getByTestId("s04-health-h1-evidence")).toContainText("1 h");
  await expect(page.getByTestId("s04-rent-collector-vault0")).toHaveAttribute("aria-checked", "true");
  await assertNoHorizontalOverflow(page);
}

async function review(page: Page, c: Creation, j: Journal, retry = false) {
  await page.getByTestId(retry ? "s04-sign-retry" : "s04-create").click();
  const sheet = page.getByTestId("s04-sign");
  await expect(sheet.getByTestId("s04-hold")).toBeEnabled();
  const list = sheet.getByTestId("s04-sign-members").locator("li");
  await expect(list).toHaveCount(c.members.length);
  for (const [i, member] of c.members.entries()) {
    await expect(list.nth(i)).toContainText(member);
    const role = i === 1 ? "Vote" : i === 3 ? "Propose" : "Propose · Vote · Execute";
    await expect(list.nth(i).locator("span").first()).toHaveText(`${i ? `Member ${i + 1}` : "You"} · ${role}`);
  }
  const details = (await sheet.getByTestId("s04-sign-summary").locator("dd").allTextContents()).map(normalize);
  const total = normalize(await sheet.getByTestId("s04-total").innerText());
  const addresses = sheet.locator("details").filter({ hasText: "New squadron address" });
  await addresses.locator("summary").click();
  const [multisig, vault] = await addresses.locator("span").allInnerTexts();
  if (!multisig || !vault || !j.created.has(multisig)) throw new Error("Review does not match a simulated address.");
  const multisigPda = new PublicKey(multisig);
  expect(sqds.getVaultPda({ multisigPda, index: 0 })[0].toBase58()).toBe(vault);
  expect(c.chain.svm.getAccount(multisigPda)).toBeNull();
  c.checkBalances(0n);
  expect(j.sends).toBe(0);
  await assertNoHorizontalOverflow(page);
  return { multisig, vault, details, total };
}

async function confirm(page: Page, touch = false) {
  const hold = page.getByTestId("s04-hold");
  await hold.click({ trial: true });
  if (!touch) return holdToConfirm(page, "s04-hold");
  const box = (await hold.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    await hold.waitFor({ state: "detached", timeout: 8_000 });
  } finally {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }
}

async function verifyMembers(page: Page, c: Creation, viewer: 0 | 1 | 3) {
  await expect(page.getByTestId("s12-formation")).toBeVisible();
  await expect(page.getByTestId("s12-threshold")).toContainText("2 of 3");
  await expect(page.getByTestId("s12-timelock")).toContainText("1 h");
  await expect(page.getByTestId("s12-config-authority")).toContainText("Member vote");
  await expect(page.getByTestId("s12-rent-collector")).toContainText("Vault 0");
  await expect(page.getByTestId("s12-transaction-index")).toHaveText("0");
  await expect(page.getByTestId(`s12-member-${c.members[viewer]}-you`)).toBeVisible();
  for (const [i, member] of c.members.entries()) {
    for (const [action, bit] of [["propose", 1], ["vote", 2], ["execute", 4]] as const) {
      await expect(page.getByTestId(`s12-member-${member}-${action}`))
        .toHaveAttribute("data-on", String(Boolean(c.masks[i]! & bit)));
    }
  }
  await expect(page.getByTestId("s12-change")).toHaveCount(viewer === 1 ? 0 : 1);
  await assertNoHorizontalOverflow(page);
}

async function finish(page: Page, c: Creation, j: Journal, restoreMarkets = false) {
  const result = page.getByTestId("s04-result");
  await expect(result).toContainText("It’s saved on this device.");
  await expect(result.getByTestId("s04-result-address")).toContainText(j.multisig);
  await result.getByText("Transaction details").click();
  await expect(result.getByTestId("s04-result-signature")).toContainText(j.signature);
  expect(j.status).toEqual(new Set(c.chain.endpoints));
  await page.getByTestId("s04-open").click();
  if (restoreMarkets) {
    // Missing venue accounts leave exposure unknown. Never announce an empty vault on that evidence.
    const error = page.getByTestId("s05-error");
    await expect(error).toContainText("positions");
    await expect(page.getByTestId("s05-unfunded")).toHaveCount(0);
    await expect(page.getByTestId("s05-nav")).toHaveCount(0);
    const retry = error.getByRole("button", { name: "Try again" });
    await expect(retry).toBeEnabled();
    supplyMarketAccounts(c.chain);
    await retry.click();
  }
  await expect(page.getByTestId("s05-unfunded")).toContainText("Receive SOL or tokens");
  await expect(page.getByTestId("s05-send")).toHaveCount(0);
  await page.getByTestId("s05-receive").click();
  const receive = page.getByRole("dialog", { name: "Receive" });
  await expect(receive).toBeVisible();
  const address = await receive.getByTestId("s06-receive-address").textContent();
  const vault = sqds.getVaultPda({ multisigPda: new PublicKey(j.multisig), index: 0 })[0];
  expect(address?.replace(/\s/g, "")).toBe(vault.toBase58());
  await receive.getByRole("button", { name: "Close" }).click();
  await expect(receive).toBeHidden();
  expect(new URL(page.url()).pathname).toBe(`/s/${j.multisig}`);
  expect(await read(page, c.receiptKey)).toBeNull();
  expect(await read(page, BOOK_KEY)).toMatchObject({
    added: [j.multisig], current: j.multisig, names: { [j.multisig]: c.label },
  });
  expect(await read(page, LEGACY_BOOK_KEY)).toBeNull();
  expect(await read(page, bookKey("devnet"))).toBeNull();
  await page.reload();
  await expect(page.getByTestId("s05-unfunded")).toBeVisible();
  await page.getByTestId("s05-members").click();
  await verifyMembers(page, c, 0);
  await page.goto("/squadrons");
  await expect(page.getByTestId(`s03-row-${j.multisig}-name`)).toHaveText(c.label);
  await expect(page.getByTestId(`s03-row-${j.multisig}-current`)).toBeVisible();
  expect(j.errors).toBe(0);
}

async function discover(browser: Browser, app: string, c: Creation, ms: string, proposer?: Keypair) {
  const context = await browser.newContext({ ...phone, baseURL: app, serviceWorkers: "block" });
  try {
    const journal = await isolate(context, app, c.chain);
    const page = await context.newPage();
    await page.clock.install({ time: Number(c.chain.svm.getClock().unixTimestamp) * 1000 });
    const wallet = await attachEd25519Wallet(page, proposer ?? c.voter, { name: proposer ? "Proposer" : "Voter" });
    await page.goto("/squadrons");
    const row = page.getByTestId(`s03-row-${ms}`);
    await expect(row).toBeVisible();
    await expect(row).not.toContainText(c.label);
    expect(await read(page, c.receiptKey)).toBeNull();
    await row.getByRole("link").click();
    await page.getByTestId("s05-members").click();
    await verifyMembers(page, c, proposer ? 3 : 1);
    const unknown = Keypair.generate().publicKey;
    await page.goto(`/s/${unknown.toBase58()}/members`);
    await expect(page.getByTestId("s12-error")).toBeVisible();
    await expect(page.getByTestId("s12-formation")).toHaveCount(0);
    await expect(page.getByTestId("s12-change")).toHaveCount(0);
    expect(c.chain.svm.getAccount(unknown)).toBeNull();
    expect(wallet.signedSignatures).toHaveLength(0);
    expect(journal.sends).toBe(0);
    expect(journal.errors).toBe(0);
  } finally {
    await context.close();
  }
}

test("Welcome to creation, cancel, refuse, retry once and discover as a vote-only member", async ({ page, browser, baseURL }) => {
  const chain = await startRehearsalChain();
  try {
    const c = prepare(chain, 0n);
    const j = await isolate(page.context(), baseURL!, chain);
    const wallet = await start(page, c);
    await form(page, c);
    const canceled = await review(page, c, j);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s04-sign")).toHaveCount(0);
    await expect(page.getByTestId("s04-name")).toHaveValue(c.label);
    const refused = await review(page, c, j);
    await page.getByTestId("s04-hold").click();
    await expect(page.getByTestId("s04-hold")).toBeEnabled();
    wallet.setReject(true);
    await confirm(page);
    await expect(page.getByTestId("s04-sign-failed")).toHaveText("Founder did not sign.");
    expect(wallet.signedSignatures).toHaveLength(0);
    expect(await read(page, c.receiptKey)).toBeNull();
    wallet.setReject(false);
    const quote = await review(page, c, j, true);
    expect(new Set([canceled.multisig, refused.multisig, quote.multisig]).size).toBe(3);
    await confirm(page);
    await finish(page, c, j, true);
    await discover(browser, baseURL!, c, j.multisig);
    expect(wallet.signedSignatures).toEqual([j.signature]);
    for (const old of [canceled, refused]) expect(chain.svm.getAccount(new PublicKey(old.multisig))).toBeNull();
    assertLedger(c, j, quote);
  } finally {
    await chain.close();
  }
});

test.describe("Phone with a synthetic nonzero program charge", () => {
  test.use(phone);
  test("A proposal-only member adds no vote, tab recovery checks both providers without resending", async ({ page, context, browser, baseURL }) => {
    const chain = await startRehearsalChain();
    try {
      const proposer = Keypair.generate();
      const c = prepare(chain, 12_345_678n, proposer);
      supplyMarketAccounts(chain);
      const j = await isolate(context, baseURL!, chain);
      const wallet = await start(page, c);
      await form(page, c);
      const quote = await review(page, c, j);
      j.hide = true;
      await confirm(page, true);
      await expect.poll(() => j.hidden).toBeGreaterThan(0);
      await expect.poll(() => !!chain.svm.getAccount(new PublicKey(quote.multisig))).toBe(true);
      const receipt = {
        network: "mainnet-beta", creator: c.members[0], label: c.label, signature: j.signature,
        slot: c.slot, lastValidBlockHeight: c.slot - 1 + 150, multisig: quote.multisig,
        createKey: j.created.get(quote.multisig),
      };
      expect(await read(page, c.receiptKey)).toEqual(receipt);
      await page.close();
      expect(wallet.signedSignatures).toEqual([j.signature]);
      const sends = j.sends;
      j.hide = false;
      chain.setSecondaryTamper(quote.multisig);
      const next = await context.newPage();
      const restored = await attachEd25519Wallet(next, c.founder, { name: "Founder", autoConnect: false });
      await next.goto("/create");
      await expect(next.getByTestId("s04-pending")).toContainText("without signing or sending another transaction");
      expect(await read(next, c.receiptKey)).toEqual(receipt);
      await expect(next.getByTestId("s04-create")).toHaveCount(0);
      await next.getByTestId("s04-check-status").click();
      await expect(next.getByTestId("s04-pending").getByRole("alert")).toBeVisible();
      await expect(next.getByTestId("s04-open")).toHaveCount(0);
      expect(await read(next, c.receiptKey)).toEqual(receipt);
      chain.setSecondaryTamper(null);
      await next.getByTestId("s04-check-status").click();
      await finish(next, c, j);
      await discover(browser, baseURL!, c, j.multisig, proposer);
      expect(restored.signedSignatures).toHaveLength(0);
      expect(j.sends).toBe(sends);
      assertLedger(c, j, quote);
    } finally {
      await chain.close();
    }
  });
});
