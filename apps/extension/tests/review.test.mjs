/** The actual Apps page plus the unpacked companion. Both HTTPS origins are local fixtures. */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { expect } from "@playwright/test";
import { ComputeBudgetProgram, Keypair, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { multisigPda, vaultPda, squadsInstructionName, SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { signTransactionBytes } from "../../web/e2e/support/wallet.ts";
import { installSigningNetwork } from "../../web/e2e/support/signingNetwork.ts";
import { walletInit } from "../../web/src/features/send/check/fakeWallet.ts";
import { RECIPIENT } from "../../web/src/features/send/check/constants.ts";
import { transferBytes } from "../../web/src/features/import/check/transfer.ts";
import { APP } from "../companion/policy.mjs";
import { start, origin, action } from "./profile.mjs";

const multisig = multisigPda(snapshot.createKey);
const address = vaultPda(multisig, 0);
const url = APP + "/s/" + multisig + "/apps";

async function localReview(t) {
  const root = fileURLToPath(new URL("../../web/", import.meta.url));
  const server = await createServer({ root, server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error" });
  await server.listen();
  t.after(() => server.close());
  const port = server.httpServer.address().port;
  const failures = [];
  const browser = await start(t, async (route, u) => {
    if (route.request().method() !== "GET") return route.abort();
    // Never copy cookies or credentials or forward a redirect. All requests target this server.
    const res = await fetch("http://127.0.0.1:" + port + u.pathname + u.search, {
      redirect: "error", headers: { accept: route.request().headers().accept || "*/*" },
    });
    if (!res.ok && !u.pathname.endsWith("favicon.ico")) failures.push([res.status, u.pathname]);
    await route.fulfill({ status: res.status, contentType: res.headers.get("content-type") || "text/plain",
      body: Buffer.from(await res.arrayBuffer()) });
  });
  t.after(() => browser.close());
  browser.setDefaultTimeout(25000);
  const app = await browser.newPage();
  app.on("pageerror", err => failures.push(err.message));
  const signer = Keypair.generate();
  const member = signer.publicKey.toBase58();
  const signed = [];
  await app.exposeBinding("__osqTransferTestSigner", ({ page, frame }, raw) => {
    assert.equal(page, app);
    assert.equal(frame, app.mainFrame());
    assert.equal(page.url(), url);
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
  await app.goto(url);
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

async function shared(browser, app) {
  await reviewSite(app);
  const next = browser.waitForEvent("page", { predicate: p => !p.url().startsWith("chrome-extension:") });
  await app.getByTestId("apps-connect").click();
  const site = await next;
  await site.waitForLoadState("domcontentloaded");
  assert.equal(site.url(), origin + "/");
  assert.equal(await site.evaluate(() => Boolean(window.wallet)), false);
  await expect(app.getByTestId("apps-session")).toHaveAttribute("data-stage", "permission");
  const popup = await action(browser, site);
  await popup.locator("#approve").waitFor();
  assert.equal(await popup.locator("#site").textContent(), origin);
  assert.equal(await popup.locator("#address").textContent(), address);
  await popup.locator("#approve").evaluate(el => el.click());
  await site.waitForFunction(() => Boolean(window.wallet));
  const publicKey = await site.evaluate(async () => {
    const { accounts } = await window.wallet.features["standard:connect"].connect();
    return accounts[0].address;
  });
  assert.equal(publicKey, address);
  await expect(app.getByTestId("apps-session")).toHaveAttribute("data-stage", "connected");
  return site;
}

function propose(site, vault = address, version = "v0") {
  const wire = transferBytes({ vault, to: RECIPIENT, lamports: 1234n, version });
  const pending = site.evaluate(async bytes => {
    const { accounts, features } = window.wallet;
    try {
      return await features["opensquadron:proposeTransaction"].proposeTransaction({
        account: accounts[0], transaction: Uint8Array.from(bytes),
      });
    } catch (e) { return String(e.message); }
  }, [...wire]);
  pending.catch(() => {});
  return pending;
}

test("Apps reviews the real website request, rejects another vault, declines once and creates only a proposal", { timeout: 120000 }, async t => {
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
  const result = propose(site);
  await expect(app.getByTestId("s14-action")).toContainText("0.000001234 SOL");
  await app.getByTestId("s14-create").click();
  await expect(app.getByTestId("s14-review-origin")).toHaveText(origin);
  await expect(app.getByRole("dialog")).toContainText(address);
  assert.equal(signed.length, 0);
  const button = app.getByTestId("s14-hold");
  await expect(button).toHaveAccessibleName("Hold to create");
  await expect(button).toBeEnabled();
  await button.focus();
  await app.keyboard.down("Space");
  try { await app.waitForURL(APP + "/s/" + multisig + "/proposals/1"); }
  finally { await app.keyboard.up("Space"); }
  assert.deepEqual(await result, [{ status: "submitted", index: "1" }]);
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
  await site.waitForFunction(() => window.wallet.accounts.length === 0);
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
