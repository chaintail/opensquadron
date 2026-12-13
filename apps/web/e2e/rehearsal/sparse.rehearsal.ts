/** Run via playwright.sparse.config.ts against a production preview and a disposable ledger. */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { attachEd25519Wallet } from "../support/wallet.ts";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { checkPair, clock, initial, isolate, primaryBalance, seed, type Sparse } from "./sparseLedger.ts";
import { pay } from "./sparsePayment.ts";

async function connected(context: BrowserContext, s: Sparse, phone = false) {
  const page = await context.newPage();
  const wallet = await attachEd25519Wallet(page, phone ? s.chain.voter2 : s.chain.voter1, {
    name: phone ? "Second voter" : "First voter",
  });
  return { page, wallet };
}

async function unresolved(page: Page, target: string, savedSeven = false) {
  await page.goto(target);
  await expect(page.getByTestId("s06-unavailable")).toBeVisible();
  await expect(page.getByTestId("s06-vault-select-7")).toHaveCount(savedSeven ? 1 : 0);
  for (const id of ["s06-receive", "s06-send", "s06-row-SOL"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
}

async function beforeSave(page: Page, s: Sparse) {
  await unresolved(page, s.url);
  await page.goto(`/s/${s.ms}/send?vault=7&mint=SOL`);
  await expect(page.getByTestId("s07-error")).toContainText("Vault 7");
  await expect(page.getByTestId("s07-create")).toHaveCount(0);
  await expect(page.getByTestId("s07-empty")).toHaveCount(0);
  await page.goto(s.primary);
  await expect(page.getByTestId("s06-vault-select-0")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("s06-vault-select-7")).toHaveCount(0);
  await expect(page.getByTestId("s06-row-SOL-amount")).toContainText(/0\.5(?:0+)?\s*SOL/);
  expect(await saved(page, s)).toBeNull();
  await assertNoHorizontalOverflow(page);
}

const key = (s: Sparse) => `opensquadron.vaults.v1.mainnet-beta.${s.ms}`;
const saved = (page: Page, s: Sparse) => page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? "null"), key(s));

function unchanged(s: Sparse) {
  expect(s.balance(s.zero)).toBe(primaryBalance);
  expect(s.balance(s.seven)).toBe(initial);
  expect(s.balance(s.chain.recipient)).toBe(0n);
}

async function find(page: Page, s: Sparse) {
  await page.getByTestId("find-vault").click();
  const input = page.getByTestId("find-vault-index");
  const save = page.getByTestId("find-vault-save");
  for (const invalid of ["256", "07", ""]) {
    await input.fill(invalid);
    await expect(page.locator('[data-testid="find-vault-save"]:enabled')).toHaveCount(0);
  }
  await input.fill("7");
  const key = page.getByTestId("find-vault-address");
  await expect(key).toBeVisible();
  expect((await key.textContent())?.replace(/\s/g, "")).toContain(s.seven.toBase58());
  await expect(save).toContainText("Save and open vault");
  await assertNoHorizontalOverflow(page);
  return save;
}

async function selected(page: Page, s: Sparse) {
  await expect(page.getByTestId("s06-vault-select-7")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("s06-vault-context")).toContainText("Vault 7");
  await expect(page.getByTestId("s06-row-SOL-amount")).toHaveText("7.1256 SOL");
  await expect(page.getByTestId("s06-vault-select-1")).toHaveCount(0);
  await expect(page.getByTestId("s06-vault-select-6")).toHaveCount(0);
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(s.url);
  expect(await saved(page, s)).toEqual({ version: 1, network: "mainnet-beta", multisig: s.ms, indexes: [7] });
  await assertNoHorizontalOverflow(page);
}

async function blockedStorage(page: Page, s: Sparse) {
  // Restrict the failure to this document and just the vault record. Settings and keys stay usable.
  await page.evaluate(k => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage && name === k) throw new DOMException("Storage is full", "QuotaExceededError");
      return write.call(this, name, value);
    };
  }, key(s));
  const save = await find(page, s);
  await save.click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  expect(await saved(page, s)).toBeNull();
  expect(new URL(page.url()).search).toBe("?vault=0");
  await page.reload();
  await expect(page.getByTestId("s06-vault-select-0")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("s06-vault-select-7")).toHaveCount(0);
}

async function saveAndInspect(page: Page, s: Sparse, journal: Awaited<ReturnType<typeof isolate>>) {
  const save = await find(page, s);
  expect(journal.verifiedSeven.size).toBe(0);
  await save.click();
  await selected(page, s);
  expect(journal.verifiedSeven).toEqual(new Set(s.chain.endpoints));
  await page.getByTestId("s06-receive").click();
  const receive = page.getByRole("dialog", { name: "Receive" });
  await expect(receive).toBeVisible();
  const rendered = await page.getByTestId("s06-receive-address").textContent();
  expect(rendered?.replace(/\s/g, "")).toBe(s.seven.toBase58());
  await receive.getByRole("button", { name: "Close" }).click();
  await expect(receive).toBeHidden();
  await page.getByTestId("s06-vault-select-0").click();
  await expect(page.getByTestId("s06-row-SOL-amount")).toContainText(/0\.5(?:0+)?\s*SOL/);
  await page.getByTestId("s06-vault-select-7").click();
  await selected(page, s);
  await page.reload();
  await selected(page, s);
}

async function sendFromSeven(page: Page, s: Sparse) {
  const send = page.getByTestId("s06-send");
  await expect(send).toHaveAttribute("href", `/s/${s.ms}/send?vault=7&mint=SOL`);
  await send.click();
  await expect(page.getByTestId("s07-vault")).toContainText("From Vault 7");
  await expect(page.getByTestId("s07-balance")).toContainText("7.1256 SOL");
  await assertNoHorizontalOverflow(page);
}

async function network(page: Page, value: "devnet" | "mainnet-beta") {
  await page.evaluate(network => {
    const key = "opensquadron.settings.v1";
    const prior = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...prior, network }));
  }, value);
}

async function providerUnavailable(page: Page, journal: Awaited<ReturnType<typeof isolate>>) {
  journal.offline = true;
  try {
    // Primary still answers. A fresh page cannot silently accept one endpoint's data.
    await page.reload();
    await expect(page.getByTestId("s06-error")).toBeVisible();
    await expect(page.getByTestId("s06-row-SOL")).toHaveCount(0);
    await expect(page.getByTestId("s06-send")).toHaveCount(0);
    await expect(page.locator('[data-testid="find-vault-save"]:enabled')).toHaveCount(0);
    expect(journal.rejected).toBeGreaterThan(0);
  } finally {
    journal.offline = false;
  }
}

if (process.env.OSQ_SPARSE_MODE === "baseline") {
  test("53f35f76 control exposes only vault zero despite independently funded vault seven", async ({ context, baseURL }) => {
    const chain = await startRehearsalChain();
    try {
      const s = seed(chain);
      await checkPair(s);
      const journal = await isolate(context, baseURL!, s);
      const { page, wallet } = await connected(context, s);
      await page.clock.install({ time: clock(s) });
      await beforeSave(page, s);
      await expect(page.getByTestId("find-vault")).toHaveCount(0);
      await network(page, "devnet");
      await unresolved(page, s.url);
      await expect(page.getByTestId("shell-network")).toContainText(/devnet/i);
      await network(page, "mainnet-beta");
      await page.goto(s.primary);
      await expect(page.getByTestId("s06-row-SOL-amount")).toBeVisible();
      await providerUnavailable(page, journal);
      expect(journal.verifiedSquadron).toEqual(new Set(chain.endpoints));
      expect(journal.verifiedSeven.size).toBe(0);
      expect(wallet.signedSignatures).toHaveLength(0);
      expect(journal.simulations + journal.writes.size + journal.errors).toBe(0);
      unchanged(s);
    } finally {
      await chain.close();
    }
  });
} else {
  test("Find a noncontiguous vault, isolate the selection, then approve and execute a transfer from seven", async ({ browser, baseURL }) => {
    test.setTimeout(180_000);
    const chain = await startRehearsalChain();
    const contexts: BrowserContext[] = [];
    try {
      const s = seed(chain);
      await checkPair(s);
      const shared = { baseURL, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block" as const };
      const desktop = await browser.newContext({ ...shared, viewport: { width: 1280, height: 800 } });
      contexts.push(desktop);
      const a = await isolate(desktop, baseURL!, s);
      const first = await connected(desktop, s);
      await first.page.clock.install({ time: clock(s) });
      await test.step("A link cannot add an account. Compare the full PDA before saving.", async () => {
        await beforeSave(first.page, s);
        await blockedStorage(first.page, s);
        const open = await connected(desktop, s);
        await unresolved(open.page, s.url);
        await saveAndInspect(first.page, s, a);
        await selected(open.page, s);
        expect(open.wallet.signedSignatures).toHaveLength(0);
        await open.page.close();
        expect(a.verifiedSquadron).toEqual(new Set(chain.endpoints));
      });
      await test.step("No inheritance on a different network or squadron, and no invented balances offline", async () => {
        const { page, wallet } = first;
        await unresolved(page, `/s/${chain.multisig}/assets?vault=7`);
        await unresolved(page, s.url.replace("vault=7", "vault=256"), true);
        await unresolved(page, s.url + "&vault=0", true);
        await network(page, "devnet");
        await unresolved(page, s.url);
        await expect(page.getByTestId("shell-network")).toContainText(/devnet/i);
        await network(page, "mainnet-beta");
        await page.goto(s.url);
        await selected(page, s);
        await providerUnavailable(page, a);
        await page.close();
        expect(wallet.signedSignatures).toHaveLength(0);
      });
      const resumed = await connected(desktop, s);
      await resumed.page.goto(s.url);
      await selected(resumed.page, s);
      await sendFromSeven(resumed.page, s);
      const phone = await browser.newContext({
        ...shared, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
      });
      contexts.push(phone);
      const b = await isolate(phone, baseURL!, s);
      const second = await connected(phone, s, true);
      await second.page.clock.install({ time: clock(s) });
      await test.step("A clean phone must add the same index independently", async () => {
        await beforeSave(second.page, s);
        await saveAndInspect(second.page, s, b);
        await sendFromSeven(second.page, s);
        for (const journal of [a, b]) expect(journal.simulations + journal.writes.size + journal.errors).toBe(0);
        expect(resumed.wallet.signedSignatures).toHaveLength(0);
        expect(second.wallet.signedSignatures).toHaveLength(0);
        expect(s.record().transactionIndex.toString()).toBe("0");
        unchanged(s);
      });
      await test.step("Four signatures, two votes and one exact payment after the time lock", async () => {
        a.payment = b.payment = true;
        await pay(s, resumed.page, second.page);
        expect(resumed.wallet.signedSignatures).toHaveLength(2);
        expect(second.wallet.signedSignatures).toHaveLength(2);
        expect(new Set([...a.writes, ...b.writes]).size).toBe(4);
        expect(a.errors + b.errors).toBe(0);
      });
    } finally {
      try { await Promise.all(contexts.map(context => context.close())); }
      finally { await chain.close(); }
    }
  });
}
