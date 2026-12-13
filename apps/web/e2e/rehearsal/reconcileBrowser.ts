/** The receiver never signs. Each voter allows one exact held action at a time. */
import assert from "node:assert/strict";
import { expect, type BrowserContext, type Page } from "@playwright/test";
import type { Keypair, MessageV0 } from "@solana/web3.js";
import { USDC } from "@opensquadron/testkit";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { attachEd25519Wallet } from "../support/wallet.ts";
import { hold } from "./batchStopBrowser.ts";
import { activate } from "./requestSteps.ts";
import { inspectMember, type Round } from "./reconcileLedger.ts";

const mint = USDC.toBase58();
export const now = (r: Round) => Number(r.chain.svm.getClock().unixTimestamp) * 1000;
export const detail = (r: Round) => "/s/" + r.chain.multisig + "/proposals/" + r.run.ledger.index;

export async function actor(context: BrowserContext, base: string, r: Round, member: Keypair, touch: boolean) {
  const { endpoints } = r.chain;
  const { origin, protocol, hostname } = new URL(base);
  assert(protocol === "http:" && ["127.0.0.1", "localhost"].includes(hostname));
  assert.deepEqual(endpoints.map(e => new URL(e).hostname).sort(), ["127.0.0.1", "localhost"]);
  const receiver = member === r.run.requester.member;
  const state = { prompts: 0, sends: 0, simulations: 0, refused: 0, errors: 0, writes: new Set<string>() };
  const reads = endpoints.map(() => new Set<string>());
  let permitted: MessageV0 | undefined;
  let limit = 0;
  context.on("page", p => p.on("pageerror", () => state.errors++));
  await context.routeWebSocket("**/*", ws => ws.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && request.method() === "GET") return route.continue();
    const read = reads[endpoints.indexOf(url.origin)];
    if (!read || url.pathname !== "/" || url.protocol !== "http:") return route.abort();
    if (request.method() === "OPTIONS") return route.continue();
    if (request.method() !== "POST") { state.refused++; return route.abort(); }
    const batch = request.postDataJSON();
    for (const { method, params } of Array.isArray(batch) ? batch : [batch]) {
      if (method === "getAccountInfo") read.add(params[0]);
      if (method === "getMultipleAccounts") for (const key of params[0]) read.add(key);
      if (method.startsWith("get")) continue;
      if (method === "simulateTransaction" && !receiver) { state.simulations++; continue; }
      try {
        assert(method === "sendTransaction" && permitted && state.prompts === limit && !receiver);
        const signature = inspectMember(params[0], permitted, true);
        assert.equal(signature, wallet.signedSignatures[limit - 1]);
        state.writes.add(signature);
        state.sends++;
      } catch {
        state.refused++;
        return route.abort();
      }
    }
    return route.continue();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, app]) => {
    if (location.origin !== app || localStorage.getItem("opensquadron.settings.v1")) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "", explorer: "solscan",
    }));
  }, [...endpoints, origin]);
  const page = await context.newPage();
  await page.clock.install({ time: now(r) });
  const wallet = await attachEd25519Wallet(page, member, {
    name: receiver ? "Receiving member" : "Voting member",
    beforeSign(wire) {
      state.prompts++;
      assert(!receiver && permitted && state.prompts === limit);
      inspectMember(wire, permitted, false);
    },
  });

  function clean() {
    assert.equal(state.refused + state.errors, 0);
    assert.equal(state.prompts, limit);
    assert.equal(wallet.signedSignatures.length, limit);
    assert.deepEqual([...state.writes], wallet.signedSignatures);
    if (receiver) assert.equal(state.sends + state.simulations + state.prompts, 0);
  }

  async function confirm(action: "approve" | "execute", result: string) {
    assert(!receiver && !permitted);
    const original = state.simulations;
    const expected = await r.expected(action, member.publicKey);
    await activate(page.getByTestId("s10-" + action), touch);
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to " + action);
    await expect(page.getByTestId("s11-hold")).toBeEnabled();
    assert(state.simulations > original);
    clean();
    permitted = expected;
    limit++;
    try {
      await hold(page, touch);
      await expect(page.getByTestId("s11-result")).toContainText(result);
    } finally { permitted = undefined; }
    clean();
    const signature = wallet.signedSignatures.at(-1)!;
    assert.equal(r.history.signatures().at(-1), signature);
    await page.bringToFront();
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await activate(page.getByTestId("s11-copy"), touch);
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(signature);
    return page.evaluate(() => navigator.clipboard.readText());
  }
  return { page, confirm, clean, reads, state };
}

export async function request(page: Page, r: Round, touch: boolean) {
  const press = (id: string) => activate(page.getByTestId(id), touch);
  await page.goto("/s/" + r.receiver + "/assets?vault=0");
  await press("find-vault");
  await page.getByTestId("find-vault-index").fill("7");
  await expect(page.getByTestId("find-vault-address")).toContainText(r.run.owner);
  await press("find-vault-save");
  await expect(page.getByTestId("s06-vault-select-7")).toHaveAttribute("aria-checked", "true");
  await press("s06-receive");
  await expect(page.getByTestId("s06-receive-address")).toHaveText(r.run.owner);
  await press("s06-request-start");
  await activate(page.getByRole("radio", { name: "USDC", exact: true }), touch);
  await page.getByTestId("s06-request-amount").fill("1.000001");
  await press("s06-request-show");
  await expect(page.getByTestId("s06-request-total")).toHaveText("Request 1.000001 USDC");
  await expect(page.getByTestId("s06-request-qr")).toBeVisible();
  await press("s06-request-copy");
  await expect(page.getByTestId("s06-request-copy")).toHaveText("Copied");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(r.run.request("USDC"));
  await assertNoHorizontalOverflow(page);
  return link;
}

export async function amounts(page: Page, r: Round, side: "receiver" | "payer", touch: boolean) {
  const destination = side === "receiver";
  const id = destination ? r.receiver : r.chain.multisig;
  const index = destination ? 7 : 0;
  await page.goto("/s/" + id + "/assets?vault=" + index);
  await activate(page.getByTestId("s06-open-" + mint), touch);
  const amount = destination ? r.run.prior === null ? "1.000001" : "3.654321" : "10.999999";
  await expect(page.getByTestId("s06-exact")).toHaveText(amount + " USDC");
  if (!destination) await expect(page.getByTestId("s06-account-note-0")).toContainText("2.999999 USDC in the associated account. 8 USDC held separately.");
  await assertNoHorizontalOverflow(page);
}
