/** The actual Apps page plus the unpacked companion. Both HTTPS origins are local fixtures. */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { build } from "esbuild";
import { expect } from "@playwright/test";
import { ComputeBudgetProgram, Keypair, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { multisigPda, vaultPda, sha256Hex, squadsInstructionName, SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { signTransactionBytes } from "../../web/e2e/support/wallet.ts";
import { installSigningNetwork } from "../../web/e2e/support/signingNetwork.ts";
import { walletInit } from "../../web/src/features/send/check/fakeWallet.ts";
import { RECIPIENT } from "../../web/src/features/send/check/constants.ts";
import { transferBytes } from "../../web/src/features/import/check/transfer.ts";
import payments from "../../web/src/features/import/check/site-payments.json" with { type: "json" };
import lookup from "../../web/src/features/import/check/site-payments-lookups.json" with { type: "json" };
import { changeLookup, installLookupBank, lookupCounts } from "../../web/src/features/import/check/lookupBank.ts";
import { generated } from "@sqds/multisig";
import { decompileStoredMessage } from "@opensquadron/decode";
import { signingLookupTable } from "@opensquadron/solana";
import { packet, holdings } from "../../web/src/features/swap/e2e/siteFixture.ts";
import { resolveSite } from "../../web/src/features/swap/site.ts";
import { instructionHash } from "../../web/src/features/swap/siteGuard.ts";
import { verified } from "../../web/src/features/swap/quote.ts";
import { APP } from "../companion/policy.mjs";
import { start, origin, action } from "./profile.mjs";

const multisig = multisigPda(snapshot.createKey);
const address = vaultPda(multisig, 0);
const url = APP + "/s/" + multisig + "/apps";

async function localReview(t, swapRequest, setup, siteDocument) {
  const target = swapRequest ? APP + "/s/" + swapRequest.multisig + "/apps" : url;
  const root = fileURLToPath(new URL("../../web/", import.meta.url));
  const server = await createServer({ root, server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error" });
  await server.listen();
  // A successful handoff navigates to a lazy proposal route. Keep the intercepted
  // localhost server alive until outstanding module requests drain and Chromium exits.
  const pending = new Set();
  let closing = false;
  let browser;
  t.after(async () => {
    closing = true;
    try { await Promise.all(pending); }
    finally {
      try { await browser?.close(); }
      finally { await server.close(); }
    }
  });
  const port = server.httpServer.address().port;
  const failures = [];
  const serve = async (route, u) => {
    if (route.request().method() !== "GET") return route.abort();
    // Never copy cookies or credentials or forward a redirect. All requests target this server.
    const swapFixture = swapRequest && u.origin + u.pathname === target;
    const path = swapFixture ? "/src/features/swap/e2e/harness.html" : u.pathname;
    const res = await fetch("http://127.0.0.1:" + port + path + u.search, {
      redirect: "error", headers: { accept: route.request().headers().accept || "*/*" },
    });
    if (!res.ok && !u.pathname.endsWith("favicon.ico")) failures.push([res.status, u.pathname]);
    await route.fulfill({ status: res.status, contentType: res.headers.get("content-type") || "text/plain",
      body: swapFixture
        ? (await res.text()).replace('src="./harness.tsx"', 'src="/src/features/swap/e2e/harness.tsx"')
        : Buffer.from(await res.arrayBuffer()) });
  };
  browser = await start(t, (route, u) => {
    if (closing) return route.abort();
    const task = serve(route, u);
    pending.add(task);
    return task.finally(() => pending.delete(task));
  }, siteDocument);
  browser.setDefaultTimeout(25000);
  const app = await browser.newPage();
  app.on("pageerror", err => failures.push(err.message));
  const signer = Keypair.generate();
  const member = signer.publicKey.toBase58();
  const signed = [];
  await app.exposeBinding("__osqTransferTestSigner", ({ page, frame }, raw) => {
    assert.equal(page, app);
    assert.equal(frame, app.mainFrame());
    assert.equal(page.url(), target);
    assert.equal(signed.length, 0);
    const tx = signTransactionBytes(raw, signer);
    signed.push(tx.signedB64);
    return tx.signedB64;
  });
  await app.addInitScript(walletInit, { address: member, testSigner: true });
  await app.addInitScript(installSigningNetwork);
  await app.addInitScript((signer) => {
    window.__opensquadronLocalChain = { signer };
    localStorage.setItem("opensquadron.wallet.v1", JSON.stringify("Solflare"));
  }, member);
  if (setup) await setup(app);
  await app.goto(target + (swapRequest ? "?case=site-shared" : ""));
  try {
    await app.getByTestId("apps-vault").waitFor();
    await app.waitForFunction(() => Boolean(window.__sendWallet));
  } catch (error) {
    assert.deepEqual(failures.slice(0, 4), []);
    throw error;
  }
  return { browser, app, failures, signed, member };
}

async function reviewSite(app) {
  await app.getByTestId("apps-url").fill(origin);
  await app.getByTestId("apps-check-site").click();
  await expect(app.getByTestId("apps-origin")).toHaveText(origin);
  await expect(app.getByTestId("apps-connect")).toBeVisible({ timeout: 10_000 });
}

// Bundle the documented adapter with the actual Wallet Standard registry for
// the isolated test page. Registration can occur after the page is already open.
async function mountExample(site) {
  const { outputFiles } = await build({
    bundle: true, write: false, platform: "browser", format: "iife",
    stdin: {
      resolveDir: fileURLToPath(new URL("../../../docs/integrations/", import.meta.url)),
      contents: `
        import { getWallets } from "@wallet-standard/app";
        import * as adapter from "./vault-app.mjs";
        // Inspect the page-visible bridge response before the adapter filters fields.
        window.receipts = [];
        window.addEventListener("message", ({ data, source }) => {
          if (source === window && data?.channel === "opensquadron.from-companion.v1" &&
              data.kind === "response" && data.result?.status) window.receipts.push(data.result);
        });
        window.example = adapter;
        window.unmount = adapter.watchVaults(getWallets(), choices => { window.choices = choices; });
      `,
    },
  });
  await site.addScriptTag({ content: outputFiles[0].text });
  assert.deepEqual(await site.evaluate(() => window.choices), []);
}

async function openDocument(browser, app) {
  await reviewSite(app);
  const next = browser.waitForEvent("page", { predicate: p => !p.url().startsWith("chrome-extension:") });
  await app.getByTestId("apps-connect").click();
  const site = await next;
  await site.waitForLoadState("domcontentloaded");
  assert.equal(site.url(), origin + "/");
  assert.equal(await site.evaluate(() => Boolean(window.wallet)), false);
  await expect(app.getByTestId("apps-session")).toHaveAttribute("data-stage", "permission");
  return site;
}

async function shareAddress(browser, site, vault) {
  const popup = await action(browser, site);
  await popup.locator("#approve").waitFor();
  assert.equal(await popup.locator("#site").textContent(), origin);
  assert.equal(await popup.locator("#address").textContent(), vault);
  await popup.locator("#approve").evaluate(el => el.click());
}

async function shared(browser, app, vault = address, example = false) {
  const site = await openDocument(browser, app);
  if (example) {
    await mountExample(site);
    await expect(app.getByTestId("apps-session")).toContainText("Share vault address");
    await expect(app.getByTestId("apps-end")).toHaveText("Cancel");
  }
  await shareAddress(browser, site, vault);
  await site.waitForFunction(() => Boolean(window.wallet));
  if (example) {
    await site.waitForFunction(() => window.choices.length === 1);
    assert.equal(await site.evaluate(() => {
      const choice = window.choices[0];
      return choice.account === null && choice.wallet === window.wallet;
    }), true);
  }
  const publicKey = await site.evaluate(async () => {
    if (window.example) {
      const account = await window.example.connectVault(window.choices[0].wallet);
      return window.choices[0].account === account && account.address;
    }
    const { accounts } = await window.wallet.features["standard:connect"].connect();
    return accounts[0].address;
  });
  assert.equal(publicKey, vault);
  await expect(app.getByTestId("apps-session")).toHaveAttribute("data-stage", "connected");
  if (example) {
    const help = app.getByTestId("apps-session-help");
    await help.locator("summary").press("Enter");
    await expect(help).toContainText("several payments or one supported Jupiter swap");
    await expect(help).toContainText("check Proposals");
    await expect(help).toContainText("Disconnect");
    await expect(app.getByTestId("apps-end")).toHaveText("Disconnect");
    await help.locator("summary").press("Space");
  }
  return site;
}

function propose(site, vault = address, version = "v0") {
  const wire = transferBytes({ vault, to: RECIPIENT, lamports: 1234n, version });
  return sendRequest(site, wire);
}

function sendRequest(site, wire) {
  const pending = site.evaluate(async bytes => {
    const { accounts, features } = window.wallet;
    try {
      if (window.example) {
        const { wallet, account } = window.choices[0];
        return await window.example.requestProposal(wallet, account, Uint8Array.from(bytes));
      }
      return await features["opensquadron:proposeTransaction"].proposeTransaction({
        account: accounts[0], transaction: Uint8Array.from(bytes),
      });
    } catch (e) { return String(e.message); }
  }, [...wire]);
  pending.catch(() => {});
  return pending;
}

for (const version of ["legacy", "v0"]) test("Apps rejects another vault, declines once and proposes one " + version + " transfer", { timeout: 120000 }, async t => {
  const { browser, app, failures, signed, member } = await localReview(t);
  const site = await shared(browser, app);
  const wrong = propose(site, vaultPda(multisig, 1));
  await expect(app.getByTestId("s14-app-invalid")).toContainText("fee payer");
  await app.getByTestId("s14-decline").click();
  assert.match(await wrong, /declined/);
  const declined = propose(site, address, "legacy");
  await expect(app.getByTestId("s14-app-origin")).toHaveText(origin);
  await expect(app.getByTestId("s14-app")).toContainText(address);
  await app.getByTestId("s14-decline").click();
  assert.match(await declined, /declined/);
  assert.equal(signed.length, 0);
  const result = propose(site, address, version);
  await expect(app.getByTestId("s14-action")).toContainText("0.000001234 SOL");
  await app.getByTestId("s14-create").click();
  await expect(app.getByTestId("s14-review-origin")).toHaveText(origin);
  await expect(app.getByRole("dialog")).toContainText(address);
  assert.equal(signed.length, 0);
  await submitProposal({ app, site, signed, member, failures }, result);
});

for (const tables of [false, true]) test("one website transaction " + (tables ? "with two verified tables" : "with static keys") +
  " creates one exact proposal for four payments and three multi-transaction calls fail", { timeout: 120000 }, async t => {
  const review = await localReview(t, undefined, tables ? installLookupBank : undefined);
  const { browser, app, signed } = review;
  const site = await shared(browser, app);
  const wire = Buffer.from(tables ? lookup.sol.transaction : payments.v0.transaction, "base64");
  const refused = await site.evaluate(async bytes => {
    const { accounts, features } = window.wallet;
    const request = { account: accounts[0], transaction: Uint8Array.from(bytes) };
    const calls = [
      features["opensquadron:proposeTransaction"].proposeTransaction,
      features["solana:signTransaction"].signTransaction,
      features["solana:signAndSendTransaction"].signAndSendTransaction,
    ];
    return Promise.all(calls.map(call => call(request, request).then(() => "accepted", e => e.message)));
  }, [...wire]);
  assert.deepEqual(refused, Array(3).fill("Review one vault request at a time."));
  await expect(app.getByTestId("s14-app")).toHaveCount(0);
  assert.equal(signed.length, 0);

  const result = sendRequest(site, wire);
  await expect(app.getByTestId("s14-app-origin")).toHaveText(origin);
  await expect(app.getByTestId("s14-app")).toContainText(address);
  await expect(app.getByTestId("s14-app")).toContainText("The site gets its status and number");
  for (const stage of ["preview", "review"]) {
    const view = stage === "preview" ? app : app.getByTestId("s14-sign");
    if (tables) {
      const details = view.getByTestId("s14-lookups");
      await details.locator("summary").press("Enter");
      await expect(details).toContainText(lookup.sol.messageSha256);
      for (const row of lookup.tables) {
        await expect(details).toContainText(row.address);
        await expect(details).toContainText(row.dataHash);
      }
    } else await expect(view.getByTestId("s14-lookups")).toHaveCount(0);
    await expect(view.getByTestId("s14-totals")).toContainText("4 payments · 3 recipients");
    await expect(view.getByTestId("s14-total")).toContainText(payments.total + " SOL");
    await expect(view.getByTestId("s14-repeat")).toContainText("Repeats payment 1. Both count.");
    for (const [i, line] of payments.payments.entries()) {
      const row = view.locator('[data-payment="' + (i + 1) + '"]');
      await expect(row).toContainText(line.amount + " SOL");
      await expect(row.getByTestId("s14-key")).toHaveText(line.recipient);
    }
    assert.equal(signed.length, 0);
    if (stage === "preview") await app.getByTestId("s14-create").click();
  }
  await expect(app.getByTestId("s14-review-origin")).toHaveText(origin);
  await expect(app.getByTestId("s14-sign")).toContainText("Mainnet");
  const create = await submitProposal({ ...review, site }, result);
  const [{ args }] = generated.vaultTransactionCreateStruct.deserialize(create.data);
  assert.equal(sha256Hex(Uint8Array.from(args.transactionMessage)), payments.v0.compactSha256);
  if (tables) {
    const verified = await lookupCounts(app);
    assert.ok(verified.clocks >= 7 && verified.reads >= 7);
  }
});

test("a closed lookup after website review refuses the wallet and returns no receipt", { timeout: 90000 }, async t => {
  const { browser, app, signed, failures } = await localReview(t, undefined, installLookupBank);
  const site = await shared(browser, app);
  const result = sendRequest(site, Buffer.from(lookup.mixed.transaction, "base64"));
  await expect(app.getByTestId("s14-total").last()).toContainText("4.000001 USDC");
  await app.getByTestId("s14-create").click();
  const button = app.getByTestId("s14-hold");
  await expect(button).toBeEnabled();
  await changeLookup(app, "closed");
  await button.focus();
  await app.keyboard.down("Space");
  try { await expect(app.getByTestId("s14-sign-stopped")).toContainText("missing or closed"); }
  finally { await app.keyboard.up("Space"); }
  assert.equal(signed.length, 0);
  assert.deepEqual(await app.evaluate(() => [...window.__opensquadronBanks.values()].flatMap(b => b.sent)), []);
  await app.keyboard.press("Escape");
  await app.getByTestId("s14-decline").click();
  assert.match(await result, /declined/);
  assert.deepEqual(failures, []);
});

async function submitProposal({ app, site, signed, member, failures }, result) {
  const button = app.getByTestId("s14-hold");
  await expect(button).toHaveAccessibleName("Hold to create");
  await expect(button).toBeEnabled();
  await button.focus();
  await app.keyboard.down("Space");
  try { await app.waitForURL(APP + "/s/" + multisig + "/proposals/1"); }
  finally { await app.keyboard.up("Space"); }
  if (result) assert.deepEqual(await result, [{ status: "submitted", index: "1" }]);
  else await expect(site.getByRole("status")).toHaveText("Proposal #1 created. Members still need to vote and execute.");
  assert.equal(signed.length, 1);
  const sent = await app.evaluate(() => [...window.__opensquadronBanks.values()].flatMap(b => b.sent));
  assert.deepEqual(sent, signed);
  const tx = VersionedTransaction.deserialize(Buffer.from(signed[0], "base64"));
  assert.equal(tx.message.staticAccountKeys[0].toBase58(), member);
  assert.equal(tx.signatures.length, 1);
  const instructions = TransactionMessage.decompile(tx.message).instructions;
  const actions = instructions.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId));
  assert.ok(actions.every(ix => ix.programId.toBase58() === SQUADS_PROGRAM_ID));
  assert.deepEqual(actions.map(ix => squadsInstructionName(ix.data)), ["vault_transaction_create", "proposal_create"]);
  const key = await crypto.subtle.importKey("raw", tx.message.staticAccountKeys[0].toBytes(), "Ed25519", false, ["verify"]);
  assert.ok(await crypto.subtle.verify("Ed25519", key, tx.signatures[0], tx.message.serialize()));
  if (result) await site.waitForFunction(() => window.wallet.accounts.length === 0);
  else await expect(site.locator("#address")).toHaveText("No vault connected");
  assert.deepEqual(failures, []);
  return actions[0];
}

for (const decision of ["submit", "decline"]) test("standalone Wallet Standard payment client · " + decision,
  { timeout: 120000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "osq-offline-site-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const output = join(directory, "payments.html");
    const script = fileURLToPath(new URL("../../../docs/integrations/build-payment-site.mjs", import.meta.url));
    const stamp = execFileSync(process.execPath, [script, output], {
      encoding: "utf8", env: { ...process.env, npm_config_offline: "true" },
    }).trim();
    const html = readFileSync(output, "utf8");
    assert.equal(stamp, createHash("sha256").update(html).digest("hex") + " " + output);

    const review = await localReview(t, undefined, installLookupBank, html);
    const { browser, app, signed, failures } = review;
    const site = await openDocument(browser, app);
    await site.setViewportSize({ width: decision === "submit" ? 320 : 390, height: 780 });
    await site.emulateMedia({ colorScheme: decision === "submit" ? "dark" : "light" });
    await expect(site).toHaveTitle("Local payment rehearsal");
    await expect(site.locator("#payments li")).toHaveCount(4);
    await expect(site.locator("#total")).toHaveText("0.746913586 SOL");
    await expect(site.locator("#payments")).toContainText("repeats 1");
    for (const [i, line] of payments.payments.entries()) {
      const row = site.locator("#payments li").nth(i);
      await expect(row.locator("strong")).toHaveText(line.amount + " SOL");
      await expect(row.locator("code")).toHaveText(line.recipient);
    }
    await expect(site.locator("#connect")).toBeDisabled();
    await expect(site.locator("#review")).toBeDisabled();
    await shareAddress(browser, site, address);
    await site.bringToFront();
    await expect(site.locator("#connect")).toBeEnabled();
    await site.locator("#connect").click();
    await expect(site.locator("#address")).toHaveText(address);
    assert.equal(await site.evaluate(() =>
      document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll("button, code, strong")].every(el =>
        el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)
    ), true);
    await site.locator("#review").click();
    await expect(site.locator("#review")).toBeDisabled();
    await expect(app.getByTestId("s14-app-origin")).toHaveText(origin);
    await expect(app.getByTestId("s14-totals")).toContainText("4 payments · 3 recipients");
    await expect(app.getByTestId("s14-total")).toContainText("0.746913586 SOL");
    assert.equal(signed.length, 0);
    await app.bringToFront();
    if (decision === "decline") {
      await app.getByTestId("s14-decline").click();
      await expect(site.getByRole("status")).toHaveText("No receipt. Check Apps in OpenSquadron before trying again.");
      await expect(site.locator("#review")).toBeDisabled();
      await site.bringToFront();
      await site.locator("#disconnect").click();
      await expect(site.locator("#address")).toHaveText("No vault connected");
      assert.equal(signed.length, 0);
      assert.deepEqual(await app.evaluate(() => [...window.__opensquadronBanks.values()].flatMap(b => b.sent)), []);
      assert.deepEqual(failures, []);
      return;
    }

    await app.getByTestId("s14-create").click();
    await expect(app.getByTestId("s14-review-origin")).toHaveText(origin);
    const details = app.getByTestId("s14-sign").getByTestId("s14-lookups");
    await details.locator("summary").press("Enter");
    await expect(details).toContainText(lookup.sol.messageSha256);
    const create = await submitProposal({ ...review, site }, null);
    const [{ args }] = generated.vaultTransactionCreateStruct.deserialize(create.data);
    assert.equal(sha256Hex(Uint8Array.from(args.transactionMessage)), lookup.sol.inlineCompactSha256);
    await expect(site.locator("#review")).toBeDisabled();
  });

test("Disconnect in Apps clears the site adapter and refuses a stale account before review", { timeout: 90000 }, async t => {
  const { browser, app, signed, failures } = await localReview(t);
  const site = await shared(browser, app, address, true);
  await site.evaluate(() => { window.previous = window.choices[0]; });
  await app.getByTestId("apps-end").press("Enter");
  await expect(app.getByTestId("apps-notice")).toHaveText("Disconnected from the site.");
  await site.waitForFunction(() => window.choices[0].account === null && !window.wallet.accounts.length);
  const wire = transferBytes({ vault: address, to: RECIPIENT, lamports: 1234n, version: "v0" });
  await assert.rejects(site.evaluate(bytes => {
    const { wallet, account } = window.previous;
    return window.example.requestProposal(wallet, account, Uint8Array.from(bytes));
  }, [...wire]), /connected mainnet vault/);
  await site.evaluate(() => window.unmount());
  await expect(app.getByTestId("apps-session")).toHaveCount(0);
  // A transfer review is the first operation that would create the fixture bank.
  assert.equal(await app.evaluate(() => window.__opensquadronBanks === undefined), true);
  assert.equal(signed.length, 0);
  assert.deepEqual(failures, []);
});

test("a disconnected member revokes a pending website request without sending anything", { timeout: 90000 }, async t => {
  const { browser, app, signed, failures } = await localReview(t);
  const site = await shared(browser, app);
  const result = propose(site);
  await expect(app.getByTestId("s14-app-origin")).toHaveText(origin);
  await app.getByTestId("s14-create").click();
  await expect(app.getByTestId("s14-hold")).toBeEnabled();
  await app.evaluate(() => window.__sendWallet.disconnect());
  await expect(app.getByTestId("s14-hold")).toHaveCount(0);
  assert.match(await result, /connection ended/);
  await site.waitForFunction(() => window.wallet.accounts.length === 0);
  await expect(app.getByTestId("apps-site-swap")).toBeVisible();
  assert.equal(await app.evaluate(() => [...window.__opensquadronBanks.values()].flatMap(b => b.sent).length), 0);
  assert.equal(signed.length, 0);
  assert.deepEqual(failures, []);
});

test("a second provider on Devnet stops the connection before any site is opened", { timeout: 90000 }, async t => {
  const { browser, app, signed, failures } = await localReview(t);
  const pages = browser.pages().length;
  await reviewSite(app);
  await app.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, options) => {
      if (String(input) !== "https://test-vault-b.invalid") return original(input, options);
      const { id } = JSON.parse(options.body);
      return Response.json({ id, jsonrpc: "2.0", result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
    };
  });
  await app.getByTestId("apps-connect").click();
  await expect(app.getByTestId("apps-notice")).toContainText("Couldn’t verify");
  assert.equal(browser.pages().length, pages);
  assert.equal(signed.length, 0);
  assert.deepEqual(failures, []);
});

async function openSwap(t, budget = false) {
  const sample = await packet({ routed: true, budget });
  const { request } = sample;
  const context = await localReview(t, request);
  const { browser, app } = context;
  const site = await shared(browser, app, request.vaultAddress, true);
  const response = sendRequest(site, Buffer.from(request.transaction, "base64"));
  const screen = app.getByTestId("site-swap");
  await expect(screen).toContainText(origin);
  await expect(screen).toContainText(request.vaultAddress);
  await expect(screen).toContainText("Swap 2 USDC for SOL");
  await expect(screen).toContainText("0.034567264 SOL");
  assert.equal(await app.evaluate(() => window.swapFixture.quotes), 0);
  assert.equal(context.signed.length, 0);
  return { ...context, site, sample, response };
}

async function reviewSwap(app) {
  await app.getByRole("button", { name: /^(Check route|Check again)$/ }).click();
  await expect(app.getByTestId("swap-minimum")).toHaveText("0.034567264 SOL");
  await app.getByRole("button", { name: "Review proposal" }).click();
  await expect(app.getByTestId("swap-review")).toContainText(origin);
  await expect(app.getByTestId("swap-review")).toContainText("Byreal → Raydium CLMM");
  const hold = app.getByTestId("swap-hold");
  await expect(hold).toBeEnabled();
  await hold.focus();
  await app.keyboard.down("Space");
}

for (const status of ["submitted", "pending"]) {
  test("the companion returns only a " + status + " proposal receipt for the exact two-lookup swap", { timeout: 120000 }, async t => {
    const { app, failures, member, signed, site, sample, response } = await openSwap(t);
    const { bank, request } = sample;
    const terms = await resolveSite(bank.rpc, request, holdings);
    assert.equal(terms.site.tables.length, 2);
    const path = APP + "/s/" + request.multisig;
    if (status === "submitted") {
      await app.evaluate(() => { window.swapFixture.drift = true; });
      await app.getByRole("button", { name: "Check route" }).click();
      await expect(app.getByRole("button", { name: "Decline and start separate swap" })).toBeVisible();
      await expect(app.getByRole("button", { name: "Review proposal" })).toHaveCount(0);
      assert.equal(signed.length, 0);
      await app.evaluate(() => { window.swapFixture.drift = false; window.swapFixture.reprice = true; });
    } else {
      await app.evaluate(() => { window.swapFixture.splitStatus = true; });
    }
    await reviewSwap(app);
    try { await app.waitForURL(path + (status === "submitted" ? "/proposals/1" : "/swap")); }
    finally { await app.keyboard.up("Space"); }
    assert.deepEqual(await response, { status, index: "1" });
    assert.deepEqual(await site.evaluate(() => window.receipts), [{ status, index: "1" }]);
    await site.waitForFunction(() => window.wallet.accounts.length === 0 && window.choices[0].account === null);
    await site.evaluate(() => window.unmount());
    if (status === "pending") {
      await app.evaluate(() => { window.swapFixture.splitStatus = false; });
      await app.getByRole("button", { name: "Check status" }).click();
      await app.waitForURL(path + "/proposals/1");
    }
    const state = await app.evaluate(() => window.swapFixture);
    assert.equal(signed.length, 1);
    assert.equal(state.sent, 1);
    assert.ok(state.wire === signed[0] && state.quotes >= 3 && state.inner >= 3 && state.genesis >= 6);
    const tx = VersionedTransaction.deserialize(Buffer.from(state.wire, "base64"));
    assert.equal(tx.message.staticAccountKeys[0].toBase58(), member);
    assert.equal(tx.signatures.length, 1);
    const key = await crypto.subtle.importKey("raw", tx.message.staticAccountKeys[0].toBytes(), "Ed25519", false, ["verify"]);
    assert.ok(await crypto.subtle.verify("Ed25519", key, tx.signatures[0], tx.message.serialize()));
    const actions = TransactionMessage.decompile(tx.message).instructions.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId));
    assert.ok(actions.every(ix => ix.programId.toBase58() === SQUADS_PROGRAM_ID));
    assert.deepEqual(actions.map(ix => squadsInstructionName(ix.data)), ["vault_transaction_create", "proposal_create"]);
    const [{ args }] = generated.vaultTransactionCreateStruct.deserialize(actions[0].data);
    const ids = terms.site.tables.map(table => table.address);
    const { accounts } = await verified(bank.rpc, ids);
    const lookupTables = ids.map((id, i) => signingLookupTable(accounts[i], id));
    const instructions = decompileStoredMessage(Uint8Array.from(args.transactionMessage), { encoding: "compact", lookupTables });
    assert.equal(instructionHash(instructions), terms.site.instructionHash);
    assert.ok(!(await app.evaluate(() => JSON.stringify(localStorage))).includes(request.transaction));
    assert.deepEqual(failures, []);
  });
}

test("a budget request is declined and disconnected before a separate editable swap", { timeout: 90000 }, async t => {
  const { app, site, response, sample, failures, signed } = await openSwap(t, true);
  await app.getByRole("button", { name: "Decline and start separate swap" }).click();
  await expect(app.getByTestId("swap-draft")).toContainText("2 USDC");
  assert.match(await response, /declined/);
  assert.deepEqual(await site.evaluate(() => window.receipts), []);
  await site.waitForFunction(() => window.wallet.accounts.length === 0);
  assert.ok(!app.url().includes(sample.request.transaction));
  assert.equal(await app.evaluate(() => window.swapFixture.quotes), 0);
  await app.getByRole("button", { name: "Use these details" }).click();
  const field = app.getByRole("textbox", { name: "You sell" });
  await expect(field).toHaveValue("2");
  await field.fill("3");
  await expect(field).toHaveValue("3");
  assert.equal(await app.evaluate(() => window.swapFixture.sent), 0);
  assert.equal(signed.length, 0);
  assert.deepEqual(failures, []);
});

test("a site withdrawing mid-wallet cannot release a valid signed swap to the bank", { timeout: 90000 }, async t => {
  const { app, site, response, failures, signed } = await openSwap(t);
  await app.evaluate(() => { window.__sendWallet.next = "delay"; });
  await reviewSwap(app);
  await app.waitForFunction(() => !!window.__sendWallet.release);
  await app.keyboard.up("Space");
  await site.evaluate(() => window.example.disconnectVault(window.choices[0].wallet));
  assert.match(await response, /connection ended/);
  assert.deepEqual(await site.evaluate(() => window.receipts), []);
  await expect(app.getByTestId("site-swap")).toHaveCount(0);
  await app.evaluate(() => window.__sendWallet.release());
  await app.waitForFunction(() => window.__walletSigned === 1);
  assert.equal(signed.length, 1);
  assert.equal(await app.evaluate(() => window.swapFixture.sent), 0);
  assert.equal(await app.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("opensquadron.swap.pending."))), false);
  assert.deepEqual(failures, []);
});
