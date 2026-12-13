import { test, expect, type Page } from "@playwright/test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { instructions, types } from "@sqds/multisig";
import { advance, approve, createVaultTransaction, execute, makeSvm, propose, requireSuccess, setupMultisig } from "@opensquadron/testkit";
import { verifiedDataHash, type AccountInfo, type Rpc } from "@opensquadron/contracts";
import { decodeInstructions, decompileStoredMessage, parseStoredMessage } from "@opensquadron/decode";
import { loadProposals, squadronSnapshot } from "@opensquadron/squads";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { BOOK_KEY } from "../../squadrons/storedBook.ts";
import { PINNED_NOW, WALLET_NAME, injectWallet, urlFor } from "./support.ts";
import { geometry } from "./geometry.ts";
import type { NestedFixture } from "./nestedFixture.ts";

const endpoints: [string, string] = ["https://first.invalid/", "https://second.invalid/local-probe"];
const unsafeActions = ["s10-approve", "s10-execute", "s10-approve-execute", "s10-approve-anyway", "s10-ack"];
type Mode = "approve" | "cancel" | "extra" | "other-pair" | "executed";
type Control = { hold?: Promise<void>; disagreement?: boolean; close?: boolean };
type State = { nestedFixture: NestedFixture };

async function ledger(mode: Mode) {
  const svm = makeSvm();
  const lead = Keypair.generate(), second = Keypair.generate(), owner = Keypair.generate();
  const all = types.Permissions.all();
  const vote = types.Permissions.fromPermissions([types.Permission.Vote]);
  const committee = setupMultisig(svm, { member: lead, threshold: 2, timeLock: 60,
    members: [{ key: lead.publicKey, permissions: all }, { key: second.publicKey, permissions: vote }] });
  const treasury = setupMultisig(svm, { member: owner, threshold: 2, timeLock: 120, members: [
    { key: owner.publicKey, permissions: all }, { key: committee.vaultPda, permissions: vote }, { key: lead.publicKey, permissions: all },
  ] });
  svm.airdrop(second.publicKey, 5_000_000n);
  const recipient = Keypair.generate().publicKey;
  const send = SystemProgram.transfer({ fromPubkey: treasury.vaultPda, toPubkey: recipient, lamports: 1_000_000n });
  createVaultTransaction(svm, treasury, [send]);
  const payment = createVaultTransaction(svm, treasury, [send]);
  requireSuccess(propose(svm, treasury));
  requireSuccess(approve(svm, treasury));
  if (mode === "cancel" || mode === "executed") requireSuccess(approve(svm, treasury, payment.idx, lead));
  if (mode === "executed") {
    svm.airdrop(treasury.vaultPda, 5_000_000n);
    advance(svm, { secs: 120n });
    requireSuccess(await execute(svm, treasury));
    expect(svm.getAccount(recipient)!.lamports).toEqual(1_000_000n);
  }
  const ballot = (mode === "cancel" ? instructions.proposalCancelV2 : instructions.proposalApprove)({
    multisigPda: treasury.multisigPda, transactionIndex: payment.idx, member: committee.vaultPda,
  });
  const voteTx = createVaultTransaction(svm, committee, mode === "extra" ? [ballot, ballot] : [ballot]);
  requireSuccess(propose(svm, committee));
  requireSuccess(approve(svm, committee, voteTx.idx, second));

  const slot = Number(svm.getClock().slot);
  function account(address: string): AccountInfo {
    const a = svm.getAccount(new PublicKey(address))!;
    return { address, slot, owner: a.owner.toBase58(), executable: a.executable, lamports: a.lamports.toString(), dataB64: a.data.toString("base64") };
  }
  async function projection(key: PublicKey, proposalAddress: PublicKey) {
    const address = key.toBase58();
    const rpc: Pick<Rpc, "readVerified" | "getProgramAccounts"> = {
      getProgramAccounts: async () => [account(proposalAddress.toBase58())],
      readVerified: async keys => {
        const rows = keys.map(account);
        const receipts = await Promise.all(rows.map(async a => ({ address: a.address, slot, dataHash: await verifiedDataHash(Buffer.from(a.dataB64, "base64")) })));
        return { accounts: rows, read: { accounts: receipts, endpoints, match: true } };
      },
    };
    const [p] = await loadProposals(rpc as Rpc, address);
    if (!p?.innerMessageB64) throw new Error("Missing local program bytes");
    const raw = parseStoredMessage(Buffer.from(p.innerMessageB64, "base64"), "compact");
    const decoded = decodeInstructions(decompileStoredMessage(raw, { lookupTables: [] }));
    return { snapshot: squadronSnapshot(account(address), []), proposal: { ...p, ...decoded } };
  }
  const source = await projection(committee.multisigPda, voteTx.proposalPda);
  const target = await projection(treasury.multisigPda, payment.proposalPda);
  if (mode === "other-pair") source.proposal.read.endpoints = [endpoints[0], "https://unconfigured.invalid/"];
  return { state: { source, target }, account, slot, recipient: recipient.toBase58(), lead: lead.publicKey.toBase58() };
}

async function open(page: Page, mode: Mode = "approve", control: Control = {}) {
  const { state, account, slot, recipient, lead } = await ledger(mode);
  const source = state.source.snapshot.multisig, target = state.target.snapshot.multisig;
  const calls: { host: string; keys: string[]; floor: number }[] = [];
  const unexpected: string[] = [];
  await page.context().route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.hostname === "127.0.0.1") return route.continue();
    if (!endpoints.includes(url.href) || req.method() !== "POST") {
      unexpected.push(url.hostname);
      return route.abort();
    }
    const payload = req.postDataJSON();
    if (payload.method !== "getMultipleAccounts") { unexpected.push(payload.method); return route.abort(); }
    const [keys, options] = payload.params as [string[], { minContextSlot: number }];
    calls.push({ host: url.hostname, keys, floor: options.minContextSlot });
    if (control.hold && url.href === endpoints[1]) await control.hold;
    const value = keys.map(address => {
      const a = account(address);
      if (address === target && (control.close || (control.disagreement && url.href === endpoints[1]))) return null;
      if (!Number.isSafeInteger(Number(a.lamports))) throw new Error("Unsafe fixture balance");
      return { owner: a.owner, lamports: Number(a.lamports), executable: false, rentEpoch: 0, data: [a.dataB64, "base64"] };
    });
    return route.fulfill({ json: { jsonrpc: "2.0", id: payload.id, result: { value, context: { slot: slot + (keys.length === 2 ? 1 : 2) } } } });
  });
  await page.clock.setFixedTime(PINNED_NOW);
  await page.addInitScript(injectWallet, { key: lead, name: WALLET_NAME });
  await page.addInitScript(({ state, endpoints, source, target, settingsKey, bookKey }) => {
    Object.assign(window, { nestedFixture: state });
    localStorage.setItem(settingsKey, JSON.stringify({ version: 1, network: "mainnet-beta", serverUrl: "",
      rpcPrimary: endpoints[0], rpcSecondary: endpoints[1], explorer: "solscan" }));
    localStorage.setItem(bookKey, JSON.stringify({ version: 1, seeded: true, current: source, added: [source], archived: [],
      names: { [source]: "Committee", [target]: "Treasury" } }));
  }, { state, endpoints, source, target, settingsKey: STORAGE_KEY, bookKey: BOOK_KEY });
  await page.goto(urlFor("nested", `/s/${source}/proposals/1`));
  await expect(page.getByTestId("s10-unknown")).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId("s10-reject")).toBeEnabled();
  for (const id of unsafeActions) await expect(page.getByTestId(id)).toHaveCount(0);
  return { slot, calls, unexpected, state, source, target, recipient };
}

test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => document.documentElement.dataset.walletRequested)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

async function verify(page: Page) {
  const button = page.getByTestId("s10-linked-check");
  if (test.info().project.name === "390") await button.tap();
  else { await button.focus(); await button.press("Enter"); }
}

test("one vault vote, two waits and a separate payment, then an eligible member opens the exact target read-only", async ({ page }) => {
  const f = await open(page);
  const scope = page.getByTestId("s10-linked");
  await expect(scope).toContainText("This read-only check signs nothing");
  expect(f.calls).toHaveLength(0);
  const before = await page.evaluate(key => localStorage.getItem(key), BOOK_KEY);
  await verify(page);
  const source = page.getByTestId("s10-linked-source"), target = page.getByTestId("s10-linked-target");
  await expect(source).toContainText("Committee #1");
  await expect(source).toContainText("1 of 2 approvals · 1 min wait after approval");
  await expect(target).toContainText("Treasury #2");
  await expect(target).toContainText("1 of 2 approvals · 2 min wait after approval");
  await expect(target).toContainText("start this separate wait");
  await expect(page.getByTestId("s10-linked-payment")).toContainText("Only separate execution of #2 sends 0.001 SOL");
  await expect(scope).toContainText("cast one vote to approve");
  await expect(scope).toContainText("no personal vote there");
  await expect(page.getByTestId("s10-unknown")).toBeVisible();
  await expect(page.getByTestId("s10-flag-UNKNOWN_PROGRAM")).toBeVisible();
  await expect(page.getByTestId("s10-actions")).toBeVisible();
  expect(f.calls).toHaveLength(4);
  for (const host of ["first.invalid", "second.invalid"]) {
    const reads = f.calls.filter(x => x.host === host);
    expect(reads.map(x => x.floor)).toEqual([f.slot, f.slot + 1]);
    expect(reads[0]!.keys).toEqual([f.target, f.state.target.proposal.pdas.proposal]);
    expect(reads[1]!.keys).toEqual([f.source, f.state.source.proposal.pdas.proposal, f.state.source.proposal.pdas.transaction,
      f.target, f.state.target.proposal.pdas.proposal, f.state.target.proposal.pdas.transaction]);
  }
  const summary = scope.locator("summary");
  await summary.click();
  for (const address of [f.recipient, f.target, f.source, ...f.calls.at(-1)!.keys]) await expect(scope.locator("details")).toContainText(address);
  await expect(scope.locator("details code")).toHaveCount(6);
  await expect(scope).not.toContainText("local-probe");
  if (test.info().project.name === "390") await page.setViewportSize({ width: 320, height: 700 });
  expect(await scope.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const link = page.getByTestId("s10-linked-open");
  const path = `/s/${f.target}/proposals/2?review=nested&network=mainnet-beta`;
  await expect(link).toHaveAttribute("href", path);
  if (test.info().project.name === "390") await link.tap();
  else { await link.focus(); await link.press("Enter"); }
  await expect(page.getByTestId("s10-linked-page")).toContainText("Linked proposal · Read-only");
  await expect(page.getByTestId("shell-member-line")).toHaveCount(0);
  await expect(page.getByTestId("s10-amount")).toContainText("0.001");
  await expect(page.getByTestId("s10-actions")).toBeVisible();
  for (const id of [...unsafeActions, "s10-linked", "s10-dock", "s10-share", "s10-reject", "s10-cancel"]) await expect(page.getByTestId(id)).toHaveCount(0);
  const state = await page.evaluate(() => (window as unknown as State).nestedFixture);
  expect(state.details).toContain(f.target);
  expect(state.inbox ?? []).not.toContain(f.target);
  expect(await page.evaluate(key => localStorage.getItem(key), BOOK_KEY)).toBe(before);
  expect(f.calls).toHaveLength(4);
  expect(f.unexpected).toEqual([]);
  await page.goBack();
  await expect(page.getByTestId("s10-linked-check")).toBeVisible();
  await expect(page.getByTestId("s10-linked-open")).toHaveCount(0);
});
test("an executed target shows recorded approvals without claiming a former threshold or delay", async ({ page }) => {
  const f = await open(page, "executed");
  await verify(page);
  const target = page.getByTestId("s10-linked-target");
  await expect(target).toContainText("Recorded votes · 2 to approve, 0 to reject, 0 to cancel");
  await expect(target).toContainText("separately executed a transfer of 0.001 SOL");
  await expect(target).not.toContainText(/of 2 approvals|wait after approval|Current threshold/);
  await expect(page.getByTestId("s10-linked-source")).toContainText("1 of 2 approvals · 1 min wait after approval");
  expect(f.calls).toHaveLength(4);
  expect(f.unexpected).toEqual([]);
});

test("cancellation may charge the voting vault rent, with no positive action or silent refresh", async ({ page }) => {
  const f = await open(page, "cancel");
  await verify(page);
  await expect(page.getByTestId("s10-linked-review")).toContainText("cast one vote to cancel");
  await expect(page.getByTestId("s10-linked-review")).toContainText("Vault 0 would also pay any extra rent");
  await expect(page.getByTestId("s10-linked-target")).toContainText("0 of 2 votes to cancel");
  await expect(page.getByTestId("s10-linked-target")).toContainText("A partial vote does not pause execution");
  await page.evaluate(() => { (window as unknown as State).nestedFixture.changeSlot = true; });
  await page.getByRole("button", { name: "Refresh proposal" }).click();
  await expect(page.getByTestId("s10-linked-open")).toHaveCount(0);
  await expect(page.getByTestId("s10-linked-check")).toHaveText("Check linked vote");
  expect(f.calls).toHaveLength(4);
  await verify(page);
  await expect(page.getByTestId("s10-linked-open")).toBeVisible();
  await page.evaluate(() => { (window as unknown as State).nestedFixture.changeHash = true; });
  await page.getByRole("button", { name: "Refresh proposal" }).click();
  await expect(page.getByTestId("s10-linked-open")).toHaveCount(0);
  await verify(page);
  await expect(page.getByTestId("s10-linked")).toContainText("Couldn’t verify");
  await expect(page.getByTestId("s10-unknown")).toBeVisible();
  expect(f.unexpected).toEqual([]);
});

test("changed or missing target is safe and recoverable with the original instructions still available", async ({ page }) => {
  const control: Control = { disagreement: true };
  const f = await open(page, "approve", control);
  await verify(page);
  await expect(page.getByTestId("s10-linked")).toContainText("Couldn’t verify both proposals");
  await expect(page.getByTestId("s10-linked-open")).toHaveCount(0);
  await expect(page.getByTestId("s10-unknown")).toBeVisible();
  await expect(page.getByTestId("s10-actions")).toBeVisible();
  await expect(page.getByTestId("s10-linked")).not.toContainText("local-probe");
  control.disagreement = false;
  control.close = true;
  await verify(page);
  await expect(page.getByTestId("s10-linked")).toContainText("Couldn’t verify both proposals");
  await expect(page.getByTestId("s10-linked-open")).toHaveCount(0);
  control.close = false;
  await verify(page);
  await expect(page.getByTestId("s10-linked-open")).toBeVisible();
  expect(f.unexpected).toEqual([]);
});

for (const mode of ["extra", "other-pair"] as const) {
  test(`${mode} keeps the full unknown review without checking the linked vote`, async ({ page }) => {
    const f = await open(page, mode);
    await expect(page.getByTestId("s10-linked")).toHaveCount(0);
    await expect(page.getByTestId("s10-actions").locator(".pd-ix")).toHaveCount(mode === "extra" ? 2 : 1);
    await page.getByTestId("s10-raw-toggle").getByRole("button").last().click();
    await expect(page.getByTestId("s10-raw").locator(".pd-ix")).toHaveCount(mode === "extra" ? 2 : 1);
    expect(f.calls).toHaveLength(0);
    expect(f.unexpected).toEqual([]);
  });
}

test("switching providers during a pending read drops the reply and keeps the target hidden", async ({ page }) => {
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  const f = await open(page, "approve", { hold });
  try {
    await verify(page);
    await expect.poll(() => f.calls.length).toBe(2);
    await page.evaluate(key => {
      const value = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key, JSON.stringify({ ...value, rpcPrimary: "https://changed.invalid" }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, STORAGE_KEY);
    await expect(page.getByTestId("s10-linked")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.getByTestId("s10-unknown")).toBeVisible();
  await expect(page.getByTestId("s10-linked-open")).toHaveCount(0);
  expect(f.calls).toHaveLength(2);
  expect(f.unexpected).toEqual([]);
});

test("a different network cannot silently substitute a linked target", async ({ page }) => {
  const f = await open(page);
  await page.evaluate(target => {
    history.pushState(null, "", `/s/${target}/proposals/2?review=nested&network=devnet`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, f.target);
  await expect(page.getByTestId("s10-linked-page")).toContainText("Check the network");
  await expect(page.getByTestId("s10-dock")).toHaveCount(0);
  const state = await page.evaluate(() => (window as unknown as State).nestedFixture);
  expect(state.squads ?? []).not.toContain(f.target);
  expect(state.details ?? []).not.toContain(f.target);
  expect(state.inbox ?? []).not.toContain(f.target);
  expect(f.calls).toHaveLength(0);
});
for (const mode of ["day", "night"] as const) {
  test(`nested cancellation details preserve legibility and touch targets in ${mode} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: mode === "day" ? "light" : "dark", reducedMotion: "reduce" });
    await open(page, "cancel");
    await verify(page);
    const scope = page.getByTestId("s10-linked");
    await scope.locator("summary").click();
    await expect(scope.locator("details code")).toHaveCount(6);
    await geometry(page, mode, "nested");
    if (test.info().project.name === "390") {
      await page.setViewportSize({ width: 320, height: 700 });
      await geometry(page, mode, "nested");
    }
  });
}
