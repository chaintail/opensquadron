/** Production-only local rehearsal. Two users, two browser contexts, one paired test ledger. */
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { USDC } from "@opensquadron/testkit";
import { assertNoHorizontalOverflow, holdToConfirm } from "../support/page.ts";
import { attachEd25519Wallet } from "../support/wallet.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { requestLedger, type Asset, type RequestLedger } from "./requestLedger.ts";
import { sourceBrowser } from "./sourceBrowser.ts";

const mint = USDC.toBase58();

function user(browser: Browser, baseURL: string, touch: boolean) {
  return browser.newContext({
    baseURL, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block", isMobile: touch, hasTouch: touch,
    viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    permissions: ["clipboard-write", "clipboard-read"],
  });
}

async function activate(control: Locator, touch: boolean) {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  if (touch) await control.tap();
  else await control.press("Enter");
}

async function manualCopy(page: Page, id: string, expected: string, touch: boolean) {
  // Deny just one clipboard action. The selected fallback must contain every byte.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: () => Promise.reject(new Error("Clipboard blocked")) },
    });
  });
  await activate(page.getByTestId(id + "-copy"), touch);
  const raw = page.getByTestId(id + "-manual");
  await expect(raw).toBeFocused();
  await expect(raw).toHaveValue(expected);
  expect(await raw.evaluate((node: HTMLInputElement) =>
    node.readOnly && node.selectionStart === 0 && node.selectionEnd === node.value.length)).toBe(true);
  await page.evaluate(() => Reflect.deleteProperty(navigator, "clipboard"));
}

async function receive(context: BrowserContext, app: string, run: RequestLedger, asset: Asset, touch: boolean) {
  const { ledger, owner, requester } = run;
  const { state } = await sourceBrowser(context, app, ledger);
  const page = await context.newPage();
  page.on("pageerror", () => state.errors++);
  await page.clock.install({ time: Number(ledger.chain.svm.getClock().unixTimestamp) * 1000 });
  const wallet = await attachEd25519Wallet(page, requester.member, {
    name: "Requesting member",
    beforeSign() { state.attempts++; throw new Error("Receive cannot request a signature"); },
  });
  const assets = asset === "USDC";
  await page.goto("/s/" + requester.multisigPda.toBase58() + (assets ? "/assets?vault=0" : ""));
  const original = page.url();
  await activate(page.getByTestId(assets ? "s06-receive" : "s05-receive"), touch);
  await expect(page.getByTestId("s06-receive-address")).toHaveText(owner);
  await expect(page.getByTestId("s06-receive-sheet")).toContainText("Solana Mainnet");
  await manualCopy(page, "s06-receive", owner, touch);
  await activate(page.getByTestId("s06-request-start"), touch);
  if (assets) await activate(page.getByRole("radio", { name: "USDC", exact: true }), touch);
  const amount = page.getByTestId("s06-request-amount");
  await amount.fill(run.amount(asset) + "1");
  await expect(page.getByTestId("s06-request-show")).toBeDisabled();
  await amount.fill(run.amount(asset));
  await activate(page.getByTestId("s06-request-show"), touch);
  await expect(page.getByTestId("s06-request-total")).toHaveText("Request " + run.amount(asset) + " " + asset);
  await expect(page.getByTestId("s06-request-qr")).toBeVisible();
  await expect(page.getByTestId("s06-receive-qr")).toHaveCount(0);
  await expect(page.getByTestId("s06-receive-address")).toHaveText(owner);
  await manualCopy(page, "s06-request", run.request(asset), touch);
  await activate(page.getByTestId("s06-request-copy"), touch);
  await expect(page.getByTestId("s06-request-copy")).toHaveText("Copied");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toBe(run.request(asset));
  expect(page.url()).toBe(original);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(text);
  await assertNoHorizontalOverflow(page);
  await page.close();
  expect(state.attempts + state.requests + state.errors + state.simulations).toBe(0);
  expect(wallet.signedSignatures).toHaveLength(0);
  return text;
}

async function openSource(page: Page, run: RequestLedger, asset: Asset, touch: boolean) {
  const { chain, source } = run.ledger;
  const path = "/s/" + chain.multisig;
  if (asset === "USDC") {
    await page.goto(path + "/assets?vault=0");
    await activate(page.getByTestId("s06-open-" + mint), touch);
    await expect(page.getByTestId("s06-account-note-0")).toContainText("4 USDC in the associated account. 8 USDC held separately.");
    await activate(page.getByTestId("s06-detail-send-0"), touch);
    await expect(page.getByTestId("s07-source-breakdown")).toContainText(source.toBase58());
    await expect(page.getByTestId("s07-balance")).toContainText("4.00 USDC available");
  } else {
    await page.goto(path + "/send?vault=0&mint=SOL");
    await expect(page.getByTestId("s07-balance")).toContainText("SOL balance");
  }
  await expect(page.getByTestId("s07-recipient")).toBeEditable();
}

async function paste(page: Page, text: string, touch: boolean) {
  // Transport only the copied plain text across the browser-context boundary.
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await activate(page.getByTestId("s07-paste"), touch);
}

async function confirmation(page: Page, run: RequestLedger, asset: Asset, text: string, touch: boolean) {
  await paste(page, text, touch);
  const sheet = page.getByTestId("s07-request");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Mainnet");
  await expect(sheet).toContainText(/approve and execute/i);
  await expect(page.getByTestId("s07-request-amount")).toHaveText(run.amount(asset) + " " + asset);
  await expect(page.getByTestId("s07-request-owner")).toHaveText(run.owner);
  if (asset === "USDC") {
    await expect(page.getByTestId("s07-request-mint")).toHaveText(mint);
    await expect(page.getByTestId("s07-request-source")).toHaveText(run.ledger.source.toBase58());
  } else {
    await expect(page.getByTestId("s07-request-mint")).toHaveCount(0);
    await expect(page.getByTestId("s07-request-source")).toHaveCount(0);
  }
  await expect(page.getByTestId("s07-recipient")).toHaveValue("");
  await expect(page.getByTestId("s07-amount")).toHaveValue("");
  await expect(page.getByTestId("s07-sign")).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
}

async function review(page: Page, run: RequestLedger, asset: Asset, touch: boolean) {
  await activate(page.getByTestId("s07-request-copy"), touch);
  await expect(page.getByTestId("s07-request")).toHaveCount(0);
  await expect(page.getByTestId("s07-payment-origin")).toContainText("Solana Pay");
  await expect(page.getByTestId("s07-recipient")).toHaveValue(run.owner);
  await expect(page.getByTestId("s07-recipient-2")).toHaveCount(0);
  await expect(page.getByTestId("s07-amount")).toHaveValue(run.amount(asset));
  await expect(page.getByTestId("s07-amount")).toBeEditable();
  await expect(page.getByTestId("s07-memo")).toHaveValue("");
  await expect(page.getByTestId("s07-create")).toBeEnabled();
  await expect(page.getByTestId("s07-sign")).toHaveCount(0);
  await activate(page.getByTestId("s07-create"), touch);
  const payee = page.getByTestId("s07-review-recipient");
  await expect(payee).toHaveCount(1);
  await expect(payee).toContainText(run.owner);
  await expect(payee).toContainText(run.amount(asset) + " " + asset);
  await expect(page.getByTestId("s07-sign")).toContainText("Vault 0 · Mainnet");
  await expect(page.getByTestId("s07-sign")).toContainText(run.ledger.chain.vault);
  if (asset === "USDC") {
    await expect(payee).toContainText(run.destination.toBase58());
    await expect(page.getByTestId("s07-review-source")).toHaveText(run.ledger.source.toBase58());
    await expect(page.getByTestId("s07-review-mint")).toHaveText(mint);
  }
  await page.getByTestId("s07-hold").click({ trial: true });
  await assertNoHorizontalOverflow(page);
}

function observe(context: BrowserContext, run: RequestLedger, asset: Asset) {
  const { endpoints } = run.ledger.chain;
  const reads = endpoints.map(() => new Set<string>());
  const evidence = { reads, simulated: false, outbound: 0 };
  context.on("request", request => {
    const target = new URL(request.url());
    if (target.hostname === "invoice.invalid") evidence.outbound++;
    const row = reads[endpoints.indexOf(target.origin)];
    if (!row || request.method() !== "POST") return;
    const json = request.postDataJSON();
    for (const { method, params } of Array.isArray(json) ? json : [json]) {
      if (method === "getMultipleAccounts") for (const key of params[0]) row.add(key);
      if (method === "getAccountInfo") row.add(params[0]);
      if (method === "simulateTransaction" && run.matchesSimulation(params[0], asset)) evidence.simulated = true;
    }
  });
  return evidence;
}

for (const touch of [false, true]) test.describe(touch ? "390px touch" : "desktop keyboard", () => {
  for (const asset of ["USDC", "SOL"] as const) test(
    asset === "USDC" ? "request from Assets, review the exact associated source" : "request one lamport from Overview",
    async ({ browser, baseURL }) => {
      const chain = await startRehearsalChain();
      let receiver: BrowserContext | undefined, payer: BrowserContext | undefined;
      try {
        const run = requestLedger(chain);
        receiver = await user(browser, baseURL!, touch);
        const text = await receive(receiver, baseURL!, run, asset, touch);
        payer = await user(browser, baseURL!, touch);
        const { state, tab } = await sourceBrowser(payer, baseURL!, run.ledger);
        const evidence = observe(payer, run, asset);
        const { page, wallet } = await tab();
        await openSource(page, run, asset, touch);
        const original = page.url();
        await confirmation(page, run, asset, text, touch);
        expect(state.attempts + state.requests + state.simulations).toBe(0);
        await review(page, run, asset, touch);
        expect(page.url()).toBe(original);
        expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(text);
        expect(evidence.simulated).toBe(true);
        for (const read of evidence.reads) {
          expect(read.has(run.owner) && read.has(chain.vault)).toBe(true);
          if (asset === "USDC") expect(read.has(run.destination.toBase58()) && read.has(mint) &&
            read.has(run.ledger.source.toBase58()) && read.has(run.ledger.other.toBase58())).toBe(true);
        }
        expect(state.attempts + state.requests + state.forbidden + state.errors).toBe(0);
        run.check(false);
        if (asset === "USDC" && !touch) {
          state.allowWrite = state.allowSign = true;
          await holdToConfirm(page, "s07-hold");
          await expect(page).toHaveURL(new URL("/s/" + chain.multisig + "/proposals/" + run.ledger.index, baseURL).href);
          await expect(page.getByTestId("s10")).toHaveAttribute("data-status", "active");
          state.allowWrite = state.allowSign = false;
          expect(state.attempts).toBe(1);
          expect(state.writes.size).toBe(1);
          expect(wallet.signedSignatures).toHaveLength(1);
          run.check(true);
        } else {
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("s07-sign")).toHaveCount(0);
          expect(state.attempts + state.requests).toBe(0);
          expect(wallet.signedSignatures).toHaveLength(0);
          run.check(false);
        }
        expect(state.errors + state.forbidden + evidence.outbound).toBe(0);
      } finally {
        try { await payer?.close(); }
        finally {
          try { await receiver?.close(); }
          finally { await chain.close(); }
        }
      }
    },
  );

  test("decline incompatible requests and cancel without replacing a draft or opening the wallet", async ({ browser, baseURL }) => {
    const chain = await startRehearsalChain();
    let payer: BrowserContext | undefined;
    try {
      const run = requestLedger(chain);
      payer = await user(browser, baseURL!, touch);
      const { state, tab } = await sourceBrowser(payer, baseURL!, run.ledger);
      const evidence = observe(payer, run, "USDC");
      const { page, wallet } = await tab();
      const wrong = "/s/" + chain.multisig + "/send?vault=0&mint=" + mint +
        "&source=" + run.ledger.other.toBase58() + "&network=mainnet-beta";
      await page.goto(wrong);
      await expect(page.getByTestId("s07-missing")).toContainText("selected source account is unavailable");
      await expect(page.getByTestId("s07-paste")).toHaveCount(0);
      await openSource(page, run, "USDC", touch);
      await page.getByTestId("s07-amount").fill("2");
      await page.getByTestId("s07-memo").fill("Keep my draft");
      const preserved = async () => {
        await expect(page.getByTestId("s07-recipient")).toHaveValue("");
        await expect(page.getByTestId("s07-amount")).toHaveValue("2");
        await expect(page.getByTestId("s07-memo")).toHaveValue("Keep my draft");
        await expect(page.getByTestId("s07-create")).toBeDisabled();
        await expect(page.getByTestId("s07-request")).toHaveCount(0);
      };
      const valid = run.request("USDC");
      for (const [input, message] of [
        [valid.replace("1.000001", "1.0000001"), /6 decimal/],
        [valid.replace("1.000001", "4.000001"), /spendable USDC/],
        [valid.replace(mint, chain.recipient.toBase58()), /unrecognized token/i],
        [valid + "&memo=invoice", /memo or reference/],
        [valid + "&reference=" + chain.recipient.toBase58(), /memo or reference/],
        [valid + "&source=" + run.ledger.other.toBase58(), /unsupported field/],
        ["solana:https%3A%2F%2Finvoice.invalid%2Frequest", /website/],
        [run.request("SOL"), /selected USDC/],
      ] as const) {
        await paste(page, input, touch);
        const notice = page.getByTestId("s07-capture");
        await expect(notice.getByRole("alert")).toContainText(message);
        await activate(notice.getByRole("button", { name: "Dismiss" }), touch);
        await preserved();
      }
      await paste(page, valid, touch);
      await expect(page.getByTestId("s07-request-copy")).toContainText("Replace");
      await activate(page.getByTestId("s07-request-cancel"), touch);
      await preserved();
      await assertNoHorizontalOverflow(page);
      expect(state.attempts + state.requests + state.simulations + state.forbidden + state.errors + evidence.outbound).toBe(0);
      expect(wallet.signedSignatures).toHaveLength(0);
      run.check(false);
    } finally {
      try { await payer?.close(); }
      finally { await chain.close(); }
    }
  });
});
