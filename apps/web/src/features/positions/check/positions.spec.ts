/** Browser integration with a local Squads bank and recorded market, custody and oracle
 * data. Both signing calls and the actual serialized transaction stay on this host. */
import { expect, test, type Page } from "@playwright/test";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import type { PerpPosition, Rpc } from "@opensquadron/contracts";
import { draftPath, type DraftPerpOrderInput } from "@opensquadron/contracts/agentic";
import { compare, multiply } from "@opensquadron/risk";
import { createJupiterReader } from "@opensquadron/venue-jupiter";
import { positions } from "@opensquadron/venue-phoenix";
import { makeChainCtx, recordingMeta } from "@opensquadron/venue-phoenix/testing";
import { createFixtureData } from "../../../data/fixture/index.ts";
import { verifiedRpc } from "../../../data/live/verified.ts";
import { createBank } from "../../send/dev/bank.ts";
import { injectWallet } from "../../hedge/e2e/wallet.ts";
import { decodeVaultMessage } from "../../hedge/engine/build.ts";
import { backed, jupiterSource, venueTime } from "../recordings.check.ts";
import { withVaultAccounts } from "../testdata.ts";
import { endpoints, venueLedger } from "../../../../e2e/rehearsal/venueLedger.ts";
import { installFixtureWallet, type WalletBridgeState } from "../../../../e2e/support/wallet.ts";
import { ledgerData } from "../../hedge/ledger.ts";

const harness = "/src/features/positions/check/index.html";
const data = createFixtureData();
test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
});

async function host(page: Page, venue: "jupiter" | "phoenix", suffix = "", holdSigning = false) {
  await injectWallet(page, data.snapshot.members[0]!.key, holdSigning);
  const calls = { lookups: 0 };
  let bank: ReturnType<typeof createBank>;
  let rpc: Rpc;
  let position: PerpPosition;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const now = venue === "jupiter" ? venueTime() : recordingMeta.observedAt;
  await page.exposeFunction("__s19Bank", async (key: string) => {
    if (bank) return { multisig: bank.multisig, vault: bank.vault, position, now };
    bank = createBank({
      createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
      threshold: 1, timeLock: 0, members: [{ key, mask: 7 }], rentCollector: null,
      vaultLamports: 2_000_000_000n, tokens: [],
    }, { confirmDelayMs: 0 });
    const { multisig, vault } = bank;
    if (venue === "jupiter") {
      const p = data.positions.find(row => row.venue === "jupiter" && row.symbol === "SOL")!;
      rpc = jupiterSource(bank.rpc, withVaultAccounts({ ...p, owner: vault }));
      position = (await createJupiterReader().positions({ rpc: verifiedRpc(rpc, new AbortController().signal), now }, vault))[0]!;
    } else {
      const phoenix = makeChainCtx({ vault }).rpc;
      rpc = backed(bank.rpc, addresses => phoenix.getAccounts(addresses));
      position = (await positions({ rpc: phoenix, now }, vault))[0]!;
    }
    return { multisig, vault, position, now };
  });
  await page.exposeFunction("__s19Call", async (name: string, args: unknown[]) => {
    const allowed = ["getAccount", "getAccounts", "readVerified", "getLatestBlockhash", "simulate", "send", "getSignatureStatuses"];
    if (!allowed.includes(name)) throw new Error("Offline fixture method unavailable");
    if (name === "getSignatureStatuses") calls.lookups++;
    if (name === "getSignatureStatuses" && suffix.includes("interrupted")) await held;
    const method = rpc[name as keyof Rpc] as (...args: unknown[]) => Promise<unknown>;
    return method.apply(rpc, args);
  });
  await page.goto(harness + "?state=default" + suffix);
  await expect(page.getByTestId("s19")).toBeVisible();
  await expect(page.getByTestId("s19-equity-" + venue)).toBeVisible();
  return { bank: bank!, p: position!, release, calls };
}

function closeHash(multisig: string, p: PerpPosition, update: Partial<DraftPerpOrderInput> = {}, ttl = 90000) {
  if (p.symbol !== "SOL") throw new Error("This fixture must resolve the SOL market");
  const args: DraftPerpOrderInput = { multisig, venue: p.venue, side: p.side, symbol: p.symbol, op: "close", vaultIndex: 0,
    notionalUsd: p.notionalUsd, collateralUsd: p.collateralUsd, maxSlippageBps: 25, ...update };
  return "#" + draftPath(multisig, { tool: "draft_perp_order", args }).split("#")[1] + "&expiresAt=" + (Date.now() + ttl);
}

for (const venue of ["jupiter", "phoenix"] as const) test(venue + " draft preserves exact full-close USD and tighter slippage", async ({ page }) => {
  const { p, bank } = await host(page, venue);
  await page.evaluate(hash => { location.hash = hash; }, closeHash(bank.multisig, p));
  const card = page.getByTestId("close-draft");
  await expect(card).toContainText(p.notionalUsd + " USD");
  await expect(card).toContainText(p.collateralUsd + " USD");
  await expect(card).toContainText("25 bps");
  await expect(page.getByTestId("s19-close-" + p.account)).toHaveCount(0);
  await card.getByRole("button", { name: "Review close" }).click();
  const sheet = page.getByTestId("s19-close-sheet");
  await expect(sheet).toContainText("25 basis points");
  await expect(sheet).toContainText(p.account);
  expect(bank.sent).toHaveLength(0);
  const limit = (await sheet.getByText("Maximum price").evaluate(el => el.nextElementSibling?.textContent?.split(" ")[0]))!;
  expect(compare(multiply(limit, "10000"), multiply(p.markPrice, "10025"))).toBeLessThanOrEqual(0);
  await confirm(page);
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #1 created");
  expect(bank.sent).toHaveLength(1);
  const msg = VersionedTransaction.deserialize(Buffer.from(bank.sent[0]!, "base64")).message;
  const squad = msg.compiledInstructions.filter(ix => msg.staticAccountKeys[ix.programIdIndex]?.toBase58() === SQUADS_PROGRAM_ID);
  expect(squad.map(ix => squadsInstructionName(Uint8Array.from(ix.data)))).toEqual(["vault_transaction_create", "proposal_create"]);
  const body = Buffer.from(squad[0]!.data);
  expect(body[8]).toBe(0);
  const actions = decodeVaultMessage(Uint8Array.from(body.subarray(14, 14 + body.readUInt32LE(10))));
  expect(actions).toMatchObject([{ kind: "perp.close", venue, market: p.symbol, account: p.account, side: p.side, limitPrice: limit }]);
  await page.getByRole("button", { name: "Review proposal #1" }).click();
  await page.waitForURL(/\/proposals\/1$/);
});

test("partial, replaced and expired drafts cannot spill into a normal close", async ({ page }) => {
  const { bank, p } = await host(page, "jupiter");
  const set = async (hash: string) => page.evaluate(fragment => { location.hash = fragment; }, hash);
  await set(closeHash(bank.multisig, p));
  const card = page.getByTestId("close-draft");
  await card.getByRole("button", { name: "Review close" }).click();
  await expect(page.getByTestId("s19-close-hold")).toBeEnabled();
  await set(closeHash(bank.multisig, p, { notionalUsd: "0.01" }));
  await expect(card).toContainText("Partial closes are unavailable");
  await expect(page.getByTestId("s19-close-hold")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Review close" })).toBeDisabled();
  await set(closeHash(bank.multisig, p, {}, -10));
  await expect(card).toContainText("expired");
  await expect(page.getByTestId("s19-close-" + p.account)).toHaveCount(0);
  expect(bank.sent).toHaveLength(0);
  await card.getByRole("link", { name: "Discard draft and view positions" }).click();
  await expect(page.getByTestId("s19-close-" + p.account)).toBeVisible();
});

type WalletSessionProbe = {
  __s20Probe: { prompts: number; cycle(): void };
  __s20Signed: string[];
  __s20Release?: () => void;
};

const cycle = (page: Page) => page.evaluate(() => (window as unknown as WalletSessionProbe).__s20Probe.cycle());
const prompts = (page: Page) => page.evaluate(() => {
  const state = window as unknown as WalletSessionProbe;
  return [state.__s20Probe.prompts, state.__s20Signed.length];
});

test("a same-key return ends the close review and permits a fresh review", async ({ page }) => {
  const { bank, p } = await host(page, "jupiter");
  const sheet = await review(page, p);
  const hold = page.getByTestId("s19-close-hold");
  await expect(hold).toBeEnabled();
  await hold.focus();
  await page.keyboard.down("Space");
  await cycle(page);
  await page.keyboard.up("Space");
  await expect(sheet).not.toBeVisible();
  expect(await prompts(page)).toEqual([0, 0]);
  expect(bank.sent).toHaveLength(0);
  const opener = page.getByTestId("s19-close-" + p.account);
  await expect(opener).toBeFocused();
  await opener.press("Enter");
  await confirm(page);
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #1 created");
  expect(await prompts(page)).toEqual([1, 1]);
  expect(bank.sent).toHaveLength(1);
});

test("a wallet response from before a same-key return cannot submit the close", async ({ page }) => {
  const { bank, p } = await host(page, "phoenix", "", true);
  const sheet = await review(page, p);
  await confirm(page);
  await page.waitForFunction(() => "__s20Release" in window);
  await cycle(page);
  await page.evaluate(() => (window as unknown as WalletSessionProbe).__s20Release!());
  await expect.poll(() => prompts(page)).toEqual([1, 1]);
  await expect(sheet).not.toBeVisible();
  await expect(page.getByTestId("perps-result")).toHaveCount(0);
  expect(bank.sent).toHaveLength(0);
});

test("a same-key return ends the margin review and permits a fresh review", async ({ page }) => {
  const ledger = await venueLedger("funded");
  const snapshot = { ...ledgerData().snapshot, transactionIndex: "0", slot: recordingMeta.rpcSlot };
  await page.addInitScript(fixture => Object.assign(window, { __marginFixture: fixture }), { snapshot, endpoints });
  const alternate = new PublicKey(snapshot.members.find(member => member.key !== ledger.member)!.key);
  await page.addInitScript({ content: `
    window.addEventListener("wallet-standard:register-wallet", ({ detail }) => detail({
      register(wallet) {
        const events = wallet.features["standard:events"];
        const subscribe = events.on;
        const listeners = new Set();
        events.on = (event, listener) => {
          const unsubscribe = subscribe(event, listener);
          listeners.add(listener);
          return () => { listeners.delete(listener); unsubscribe(); };
        };
        window.__cycleMarginWallet = () => {
          const [account] = wallet.accounts;
          const alternate = { ...account, address: ${JSON.stringify(alternate.toBase58())},
            publicKey: new Uint8Array(${JSON.stringify([...alternate.toBytes()])}) };
          for (const update of [alternate, account]) for (const listener of listeners) listener({ accounts: [update] });
        };
      },
    }));
    (${installFixtureWallet.toString()})(${JSON.stringify({ address: ledger.member, name: "Read-only margin wallet", autoConnect: true })});
    window.__marginPrompts = 0;
    Object.defineProperty(window.__e2eWallet, "reject", {
      get() { window.__marginPrompts++; return true; },
    });
  ` });
  await page.route(url => endpoints.includes(url.origin), async route => {
    const req = route.request();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const side = endpoints.indexOf(new URL(req.url()).origin);
    const body = req.postDataJSON();
    const result = Array.isArray(body) ? await Promise.all(body.map(item => ledger.rpc(side, item))) : await ledger.rpc(side, body);
    await route.fulfill({ headers, contentType: "application/json",
      body: JSON.stringify(result).replace(/"lamports":"(\d+)"/g, '"lamports":$1') });
  });
  await page.clock.install({ time: ledger.now });
  await page.goto(harness + "?state=empty&idle=fresh");
  const opener = page.getByTestId("s19-return-0");
  const sheet = page.getByTestId("s19-return-sheet");
  const hold = page.getByTestId("s19-return-hold");
  await opener.click();
  await expect(hold).toBeEnabled();
  await hold.focus();
  await page.keyboard.down("Space");
  await page.evaluate(() => (window as unknown as { __cycleMarginWallet(): void }).__cycleMarginWallet());
  await page.keyboard.up("Space");
  await expect(sheet).not.toBeVisible();
  await expect(opener).toBeFocused();
  await opener.press("Enter");
  await expect(hold).toBeEnabled();
  await expect(sheet).toContainText("50 USDC");
  await page.keyboard.press("Escape");
  await expect(sheet).not.toBeVisible();
  expect(await page.evaluate(() => {
    const wallet = window as unknown as { __marginPrompts: number; __e2eWallet: WalletBridgeState };
    return [wallet.__marginPrompts, wallet.__e2eWallet.signed];
  })).toEqual([0, 0]);
  expect(ledger.stats.returnProbes).toEqual([2, 2]);
  expect(ledger.stats.refused).toEqual([]);
});

test("a linked close changed silently while the wallet is open never reaches the bank", async ({ page }) => {
  const { bank, p } = await host(page, "jupiter", "", true);
  await page.evaluate(hash => { location.hash = hash; }, closeHash(bank.multisig, p));
  await page.getByTestId("close-draft").getByRole("button", { name: "Review close" }).click();
  await confirm(page);
  await page.waitForFunction(() => "__s20Release" in window);
  await page.evaluate(hash => {
    history.replaceState(null, "", hash);
    (window as unknown as { __s20Release: () => void }).__s20Release();
  }, closeHash(bank.multisig, p, { maxSlippageBps: 50 }));
  await expect(page.getByTestId("s19-close-failure")).toBeVisible();
  expect(bank.sent).toHaveLength(0);
});

async function review(page: Page, p: PerpPosition) {
  await page.getByTestId("s19-close-" + p.account).click();
  const sheet = page.getByTestId("s19-close-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.locator("[data-kind='perp.close']")).toHaveAttribute("data-account", p.account);
  await expect(sheet).toContainText(p.sizeBase + " SOL · 100%");
  await expect(sheet).toContainText(p.owner);
  if (p.closeFeeUsd) await expect(sheet).toContainText(p.closeFeeUsd + " USD");
  if (p.accruedFeesUsd) await expect(sheet).toContainText(p.accruedFeesUsd + " USD");
  await expect(sheet).toContainText("Approval and execution are separate");
  return sheet;
}

async function confirm(page: Page) {
  const hold = page.getByTestId("s19-close-hold");
  await expect(hold).toBeEnabled();
  await hold.scrollIntoViewIfNeeded();
  await hold.focus();
  await page.keyboard.down("Space");
  await page.waitForTimeout(1500);
  await page.keyboard.up("Space");
}

for (const venue of ["jupiter", "phoenix"] as const) {
  test(venue + " closes with one verified proposal and a separate review", async ({ page }, info) => {
    const { bank, p } = await host(page, venue, info.project.name === "phone" ? "&hosted&theme=night" : "");
    const folder = process.env.S19_PROOF_DIR;
    const capture = async (name: string) => {
      if (folder && venue === "jupiter") await page.screenshot({ path: `${folder}/${name}-${info.project.name}.png`, animations: "disabled" });
    };
    await page.evaluate(() => document.fonts.ready);
    await capture("positions");
    const sheet = await review(page, p);
    await expect(page.getByTestId("s19-close-hold")).toBeEnabled();
    await capture("review");
    const limit = await sheet.getByText("Maximum price").evaluate(el => el.nextElementSibling?.textContent?.split(" ")[0]);
    await confirm(page);
    await expect(page.getByTestId("perps-result")).toContainText("Proposal #1 created");
    expect(bank.sent).toHaveLength(1);
    const tx = VersionedTransaction.deserialize(Buffer.from(bank.sent[0]!, "base64"));
    const keys = tx.message.staticAccountKeys.map(key => key.toBase58());
    const squad = tx.message.compiledInstructions.filter(ix => keys[ix.programIdIndex] === SQUADS_PROGRAM_ID);
    expect(squad.map(ix => squadsInstructionName(Uint8Array.from(ix.data)))).toEqual(["vault_transaction_create", "proposal_create"]);
    const bytes = Buffer.from(squad[0]!.data);
    expect(bytes[8]).toBe(0);
    const actions = decodeVaultMessage(Uint8Array.from(bytes.subarray(14, 14 + bytes.readUInt32LE(10))));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "perp.close", venue, market: p.symbol, side: p.side, account: p.account, limitPrice: limit });
    if (venue === "phoenix") expect(actions[0]).toMatchObject({ sizeBase: p.sizeBase });
    await page.getByRole("button", { name: "Review proposal #1" }).click();
    await page.waitForURL(/\/proposals\/1$/);
  });
}

test("an interrupted close recovers by signature without another signature or send", async ({ page }) => {
  const { bank, p, release } = await host(page, "jupiter", "&interrupted");
  await review(page, p);
  await confirm(page);
  await expect.poll(() => bank.sent.length).toBe(1);
  const receipt = await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith("opensquadron.mainnet.perps.v1."));
    return key ? JSON.parse(localStorage.getItem(key)!) : null;
  });
  expect(receipt).toMatchObject({ venue: "jupiter", step: "close", index: "1" });
  expect(Object.keys(receipt).sort()).toEqual(["index", "lastValidBlockHeight", "signature", "step", "venue"]);
  await page.goto(harness + "?hosted");
  await expect(page.getByTestId("perps-result")).toContainText("Awaiting confirmation");
  await expect(page.getByTestId("s19-close-" + p.account)).toBeDisabled();
  release();
  await page.getByRole("button", { name: "Check status" }).click();
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #1 created");
  expect(bank.sent).toHaveLength(1);
  expect(await page.evaluate(() => (window as unknown as { __s20Signed: string[] }).__s20Signed)).toHaveLength(0);
});

test("a provider changing network during submission keeps the close and only retries its signature", async ({ page }) => {
  const { bank, p, calls } = await host(page, "phoenix", "&hosted");
  await review(page, p);
  await page.evaluate(() => {
    const state = window as Window & { retry?: boolean };
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const stored = Object.keys(localStorage).some(k => k.startsWith("opensquadron.mainnet.perps.v1."));
      if (String(input) === "https://test-vault-b.invalid" && stored && !state.retry) {
        return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init!.body)).id,
          result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
      }
      return original(input, init);
    };
  });
  await confirm(page);
  const notice = page.getByTestId("perps-result");
  const check = notice.getByRole("button", { name: "Check status" });
  const receipt = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.includes(".perps.")));
  await expect(notice).toContainText("different network");
  const saved = await receipt();
  expect(saved).toHaveLength(1);
  expect(calls.lookups).toBe(1);
  await check.click();
  await expect(check).toBeEnabled();
  await expect(notice).toContainText("different network");
  expect(calls.lookups).toBe(1);
  expect(await receipt()).toEqual(saved);
  await page.evaluate(() => { (window as Window & { retry?: boolean }).retry = true; });
  await check.click();
  await expect(notice).toContainText("Proposal #1 created");
  expect(await receipt()).toEqual([]);
  expect(calls.lookups).toBe(2);
  expect(bank.sent).toHaveLength(1);
  expect(await page.evaluate(() => (window as unknown as { __s20Signed: string[] }).__s20Signed)).toHaveLength(1);
});

test("a corrupted signature never reaches the bank", async ({ page }) => {
  const { bank, p } = await host(page, "phoenix");
  await review(page, p);
  await page.evaluate(() => Object.assign(window, { __s20Corrupt: true }) && true);
  await confirm(page);
  await expect(page.getByTestId("s19-close-failure")).toBeVisible();
  await expect(page.getByTestId("s19-close-hold")).toHaveCount(0);
  await expect(page.getByTestId("perps-result")).toHaveCount(0);
  expect(bank.sent).toHaveLength(0);
});

test("a member without initiate can inspect a close but cannot propose it", async ({ page }) => {
  const { bank, p } = await host(page, "jupiter", "&viewer");
  const sheet = await review(page, p);
  await expect(sheet).toContainText("permission to propose");
  await expect(page.getByTestId("s19-close-hold")).toHaveCount(0);
  expect(bank.sent).toHaveLength(0);
});

test("narrow text, forced colors and keyboard review fit without clipping", async ({ page }, info) => {
  await page.setViewportSize({ width: info.project.name === "phone" ? 320 : 390, height: 844 });
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  const { p } = await host(page, "jupiter", "&hosted&theme=night");
  await page.addStyleTag({ content: "html { font-size: 125% !important } .s19, .s19-sheet { font-size: 1.25rem }" });
  const clipped = () => page.evaluate(() => {
    const nodes = document.querySelectorAll("html, .s19-facts dd, .s19-coverage, .s19-metric dd, .s19-owner, .s19-card__top, .s19-detail, .s19-detail dd, .s19-sheet");
    return [...nodes].filter(el => el.scrollWidth > el.clientWidth + 2).map(el => el.className + ": " + (el.scrollWidth - el.clientWidth));
  });
  await page.evaluate(() => document.fonts.ready);
  expect(await clipped()).toEqual([]);
  const open = page.getByTestId("s19-close-" + p.account);
  expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await open.focus();
  await page.keyboard.press("Enter");
  const hold = page.getByTestId("s19-close-hold");
  await expect(hold).toBeEnabled();
  expect(await clipped()).toEqual([]);
  await hold.focus();
  await expect(hold).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("s19-close-sheet")).not.toBeVisible();
  await expect(open).toBeFocused();
});

test("a market outage keeps the position and gives a recovery action", async ({ page }) => {
  await page.goto(harness + "?partial");
  await expect(page.getByTestId("s19-equity-jupiter")).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh details" })).toBeVisible({ timeout: 15_000 });
});

test("a missing Phoenix proof disallows a close while retaining the position and its market", async ({ page }) => {
  const { p, bank } = await host(page, "phoenix", "&missingProof");
  await expect(page.getByTestId("s19-phoenix-blocked-" + p.owner)).toContainText("lacks verified trading support");
  await expect(page.getByTestId("s19-venue-phoenix")).toContainText("SOL-PERP");
  await expect(page.getByTestId("s19-close-" + p.account)).toHaveCount(0);
  expect(bank.sent).toHaveLength(0);
});

test("Phoenix review identifies the owner and market and stops before a wallet request", async ({ page }) => {
  const { p, bank } = await host(page, "phoenix");
  await expect(page.getByRole("button", { name: /Close SOL-PERP short for Vault/ })).toBeVisible();
  const sheet = await review(page, p);
  await expect(sheet).toContainText("SOL-PERP · short");
  await expect(sheet).toContainText("collateral remains in the shared trading account");
  await page.keyboard.press("Escape");
  await expect(sheet).not.toBeVisible();
  expect(bank.sent).toHaveLength(0);
});

test("idle margin, debt and an expired balance cannot be mistaken for active or spendable money", async ({ page }) => {
  for (const [mode, msg] of [["credit", "50.000001 USD"], ["debt", "-0.000001 USD"], ["stale", "Refresh to verify"]]) {
    await page.goto(harness + "?state=empty&idle=" + mode);
    const margin = page.getByTestId("s19-idle-phoenix-0");
    await expect(margin).toContainText(msg!);
    await expect(margin.getByRole("link", { name: "View assets" })).toHaveAttribute("href", `/s/${data.snapshot.multisig}/assets?vault=0`);
    await expect(page.getByTestId("s19-empty")).toContainText("No open positions");
    await expect(page.getByTestId("s19-venue-phoenix")).toHaveCount(0);
    if (mode === "stale") await expect(margin).not.toContainText("50.000001");
    if (mode === "debt") await expect(margin).toContainText("negative balance");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }
});

test("missing fees and expired marks keep positions visible with explicit valuation limits", async ({ page }) => {
  await page.goto(harness);
  await expect(page.getByTestId("s19-valuation-jupiter")).toContainText("Net equity is unavailable");
  await expect(page.getByTestId("s19-equity-jupiter")).toContainText("—");
  await expect(page.getByTestId("s19-pnl-jupiter")).toContainText("+$15.05");
  await page.goto(harness + "?state=stale");
  await expect(page.getByTestId("s19-valuation-jupiter")).toContainText("Missing or expired prices");
  await expect(page.getByTestId("s19-pnl-jupiter")).toContainText("—");
  await expect(page.getByRole("button", { name: "Refresh prices" })).toBeVisible();
  await expect(page.getByText("SOL-PERP").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
