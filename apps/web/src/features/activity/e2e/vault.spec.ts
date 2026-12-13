import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { multisigPda, vaultPda } from "@opensquadron/squads";
import { TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "@opensquadron/solana";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { createFixtureData, FIXTURE_MULTISIG, FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { MINT, OTHER, TOKEN, key, reference, settings, signature, sol, token, solChange, innerToken, tokenChange, rpcJson, type RawRecord } from "./vaultSource.ts";

const snapshot = createFixtureData().snapshot;
const multisig = multisigPda(snapshot.createKey);
const vault = (index: number) => vaultPda(multisig, index);
const watch = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const opener = (page: Page) => page.getByTestId("s15-vault-transfers");
const sheet = (page: Page) => page.getByRole("dialog", { name: "Vault transfers" });
const current = (page: Page) => page.getByTestId("s15-transfer-current");

type Fault = "none" | "different" | "missing" | "network" | "malformed" | "short-list" | "paused";
type Bank = {
  calls: { method: string; params: unknown[] }[]; rows: RawRecord[]; secondary?: RawRecord; fault: Fault; devnet: boolean;
  resume?: () => void;
};

async function boot(page: Page, options: { filter?: number; dark?: boolean; noPair?: boolean; program?: string } = {}) {
  const bank: Bank = { calls: [], rows: [sol(vault(options.filter ?? 0))], fault: "none", devnet: false };
  await page.context().route("**/*", route =>
    new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await page.clock.install({ time: FIXTURE_OBSERVED_AT + 4_000 });
  await page.addInitScript(({ key, settings, watch }) => {
    localStorage.setItem(key, JSON.stringify(settings));
    localStorage.setItem("opensquadron.watch.v1", watch);
  }, { key: STORAGE_KEY, settings: { ...settings, theme: options.dark ? "night" : "day", explorer: "solana-explorer",
    rpcSecondary: options.noPair ? null : settings.rpcSecondary }, watch });
  // Substitute only the dev balance rows. Exercise the actual account hook,
  // URL settings, cluster check, credential handling and paired transaction client.
  await page.route("**/features/activity/devStack.ts*", route => route.fulfill({
    contentType: "text/javascript",
    body: `import { createLocalStack as local } from "/src/features/activity/fixture/local.ts";
      window.balanceRequests = [];
      export function createLocalStack() {
        const stack = local();
        return { ...stack, provider: { async read(hook, params, ctx) {
          if (hook !== "useBalances") return stack.provider.read(hook, params, ctx);
          window.balanceRequests.push(params.vaultIndex);
          const row = { holder: "vault", owner: ["${vault(0)}", "${vault(1)}"][params.vaultIndex], vaultIndex: params.vaultIndex,
            asset: { symbol: "SPOOF", decimals: 6, mint: "${MINT}" }, amount: "122" };
          const accounts = ["${TOKEN}", "${key(13)}"].map(address => ({ ...row, tokenAccount: { address, program: "${options.program ?? TOKEN_PROGRAM}",
            slot: 19998, associated: false, state: "initialized" } }));
          if (!window.omitProof) ctx.tokenAccounts?.(accounts);
          return [row, row];
        } } };
      }`,
  }));
  await page.route(/^https:\/\/history-(one|two)\.test\//, async route => {
    const request = route.request();
    const url = request.url();
    if (url !== settings.rpcPrimary && url !== settings.rpcSecondary) return route.abort();
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const { method, params, id } = request.postDataJSON();
    bank.calls.push({ method, params });
    const secondary = url === settings.rpcSecondary;
    let result: unknown;
    if (method === "getGenesisHash") result = GENESIS_HASH[bank.devnet || (bank.fault === "network" && secondary) ? "devnet" : "mainnet-beta"];
    else if (method === "getSignaturesForAddress") {
      result = bank.fault === "short-list" && secondary ? [] : bank.rows.map(reference);
    } else if (method === "getTransaction") {
      const row = bank.rows.find(r => r.transaction.signatures[0] === params[0]);
      result = !row || bank.fault === "missing" ? null : bank.fault === "malformed" ? { ...row, meta: {} }
        : bank.fault === "different" && secondary ? { ...row, blockTime: 99 } : (secondary ? bank.secondary ?? row : row);
      if (bank.fault === "paused") await new Promise<void>(resolve => {
        const prior = bank.resume;
        bank.resume = () => { prior?.(); resolve(); };
      });
    } else return route.abort();
    await route.fulfill({ headers, contentType: "application/json", body: rpcJson({ jsonrpc: "2.0", id, result }) }).catch(() => undefined);
  });
  await page.goto(`/s/${FIXTURE_MULTISIG}/activity${options.filter === undefined ? "" : "?vault=" + options.filter}`);
  await expect(opener(page)).toBeVisible({ timeout: 30_000 });
  return bank;
}

async function open(page: Page) {
  if (test.info().project.name === "phone") await opener(page).tap();
  else {
    await opener(page).focus();
    await page.keyboard.press("Enter");
  }
  await expect(sheet(page)).toBeVisible();
}

test("watch mode, filtered vault, keyboard, exact receipt, private URL and unchanged proposal CSV", async ({ page }) => {
  const bank = await boot(page, { filter: 0 });
  await expect(page.getByTestId("s15-rent-watch")).toBeVisible();
  await open(page);
  await expect(sheet(page)).toContainText("Vault 0");
  await expect(sheet(page)).toContainText(vault(0));
  await expect(sheet(page)).not.toContainText(vault(1));
  await expect(sheet(page)).toContainText("history-one.test + history-two.test");
  await expect(sheet(page)).not.toContainText("never-show");
  expect(bank.calls).toEqual([]);
  const input = page.getByTestId("s15-transfer-input");
  await input.fill("1".repeat(64));
  await input.press("Enter");
  await expect(sheet(page).getByRole("alert")).toContainText("complete base58");
  expect(bank.calls).toEqual([]);
  await input.fill(signature(1));
  await input.press("Enter");
  await expect(current(page).getByTestId("s15-transfer-amount")).toHaveText("9007199.254740993 SOL");
  await expect(current(page)).toContainText("9007199254740993 lamports");
  await expect(current(page)).toContainText(signature(1));
  await expect(current(page)).toContainText("Slot 19999");
  await expect(current(page).getByRole("heading", { name: "Signature check" })).toBeFocused();
  await expect(current(page).getByRole("link")).toHaveAttribute("href", "https://explorer.solana.com/address/" + vault(0));
  await expectReadable(sheet(page));
  expect(bank.calls.map(c => c.method)).toEqual(["getGenesisHash", "getGenesisHash", "getTransaction", "getTransaction"]);
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage,
    [...document.links].map(a => a.href)]))).not.toContain(signature(1));
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  await expect(opener(page)).toBeFocused();
  const pending = page.waitForEvent("download");
  await page.getByTestId("s15-export-csv").click();
  const csv = readFileSync(await (await pending).path(), "utf8");
  expect(csv).toContain("Jupiter Perps");
  expect(csv).not.toContain(signature(1));
  expect(csv).not.toContain("9007199.254740993");
  await open(page);
  await expect(input).toHaveValue("");
  await expect(current(page)).toHaveCount(0);
});

test("latest references, mixed and failed instructions, conflicting or absent refresh, then retry", async ({ page }) => {
  const bank = await boot(page, { dark: true });
  const failed = sol(vault(1), 2);
  failed.meta.err = { InstructionError: [0, "Custom"] };
  const mixed = sol(vault(1), 3);
  mixed.transaction.message.instructions.push(mixed.transaction.message.instructions[0]!);
  bank.rows = [sol(vault(1), 1, 1n), failed, mixed];
  await open(page);
  await page.getByTestId("s15-transfer-vault").selectOption("1");
  await expect(sheet(page)).toContainText(vault(1));
  expect(bank.calls).toEqual([]);
  await page.getByTestId("s15-transfer-recent").click();
  const rows = current(page).getByTestId("s15-transfer-record");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("0.000000001 SOL");
  await expect(rows.nth(1)).toContainText("transaction failed");
  await expect(rows.nth(2)).toContainText("single direct instruction");
  await expect(current(page).getByTestId("s15-transfer-amount")).toHaveCount(1);
  await expect(rows.first().getByRole("link")).toHaveAttribute("href", "https://explorer.solana.com/tx/" + signature(1));
  await expectReadable(sheet(page));
  expect(bank.calls.filter(c => c.method === "getSignaturesForAddress").map(c => c.params))
    .toEqual([0, 1].map(() => [vault(1), { commitment: "finalized", limit: 3 }]));
  expect(bank.calls).toHaveLength(10);
  bank.fault = "short-list";
  await page.getByTestId("s15-transfer-refresh").click();
  await expect(current(page)).toContainText("disagree");
  await expect(current(page).getByTestId("s15-transfer-amount")).toHaveCount(0);
  const earlier = page.getByTestId("s15-transfer-earlier");
  await expect(earlier).toContainText("Earlier references");
  await expect(earlier.getByTestId("s15-transfer-amount")).toBeHidden();
  await earlier.locator("summary").click();
  await expect(earlier.getByTestId("s15-transfer-amount")).toBeVisible();
  bank.rows = [sol(vault(1))];
  for (const [fault, reason] of [
    ["missing", "Neither provider found"], ["different", "disagree"], ["malformed", "invalid"], ["network", "another network"],
  ] as const) {
    bank.fault = fault;
    await page.getByTestId("s15-transfer-refresh").click();
    await expect(current(page)).toContainText(reason);
    await expect(current(page).getByTestId("s15-transfer-amount")).toHaveCount(0);
  }
  await expect(earlier.getByTestId("s15-transfer-amount")).toHaveText("0.000000001 SOL");
  bank.fault = "none";
  await page.getByTestId("s15-transfer-refresh").click();
  await expect(current(page)).toContainText("9007199.254740993 SOL");
  await page.getByTestId("s15-transfer-vault").selectOption("0");
  await expect(current(page)).toHaveCount(0);
  await expect(earlier).toHaveCount(0);
  await page.getByTestId("s15-transfer-recent").click();
  await expect(current(page)).toContainText("does not reference");
  await expect(current(page).getByTestId("s15-transfer-amount")).toHaveCount(0);
});
test("token discovery is explicit, scoped and proven for the selected account, including a narrow web viewport", async ({ page }, info) => {
  const bank = await boot(page, { filter: 1, dark: true });
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 720 });
  await open(page);
  const requests = () => page.evaluate(() => (window as unknown as { balanceRequests: number[] }).balanceRequests);
  expect(await requests()).toEqual([]);
  await page.getByTestId("s15-transfer-tokens").click();
  const select = page.getByTestId("s15-transfer-token");
  await expect(select).toBeVisible();
  expect(await requests()).toEqual([1]);
  await expect(sheet(page)).not.toContainText("SPOOF");
  await select.selectOption(TOKEN);
  await expect(sheet(page)).toContainText(TOKEN);
  await expect(sheet(page)).toContainText(MINT);
  await expect(sheet(page)).toContainText("Slot 19998");
  expect(bank.calls.map(c => c.method)).toEqual(["getGenesisHash", "getGenesisHash"]);
  bank.rows = [token(TOKEN, OTHER)];
  await page.getByTestId("s15-transfer-recent").click();
  await expect(current(page)).toContainText("Outgoing instruction");
  await expect(current(page)).toContainText("18446744073709.551615 tokens");
  await expect(current(page)).toContainText("18446744073709551615 base units");
  await expect(current(page)).toContainText(OTHER);
  await expectReadable(sheet(page));
  expect(bank.calls.filter(c => c.method === "getSignaturesForAddress").map(c => c.params[0])).toEqual([TOKEN, TOKEN]);
  await select.selectOption(key(13));
  await expect(current(page)).toHaveCount(0);
  await page.evaluate(() => { Object.assign(window, { omitProof: true }); });
  await sheet(page).getByRole("button", { name: "Refresh accounts" }).click();
  await expect(sheet(page)).toContainText("Could not verify token accounts");
  await expect(page.getByTestId("s15-transfer-recent")).toHaveCount(0);
  expect(await requests()).toEqual([1, 1]);
  await page.getByTestId("s15-transfer-sol").click();
  await expect(page.getByTestId("s15-transfer-input")).toBeVisible();
  await expect(sheet(page)).not.toContainText(MINT);
});

test("cancel, close, and a network change discard late responses and maintain network-bound explorer links", async ({ page }) => {
  const bank = await boot(page);
  await open(page);
  bank.rows = [solChange(vault(0), 500n, 1n)];
  const start = async () => {
    bank.fault = "paused";
    await page.getByTestId("s15-transfer-input").fill(signature(1));
    await page.getByTestId("s15-transfer-check").click();
    await expect.poll(() => typeof bank.resume).toBe("function");
    await expect(page.getByTestId("s15-transfer-cancel")).toBeFocused();
  };
  function resume() {
    bank.fault = "none";
    bank.resume?.();
    delete bank.resume;
  }
  try {
    await start();
    await page.keyboard.press("Enter");
    await expect(current(page)).toContainText("Check cancelled");
    await expect(sheet(page).getByTestId("s15-transfer-net-amount")).toHaveCount(0);
    resume();
    await start();
    await sheet(page).getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    resume();
    await open(page);
    await expect(page.getByTestId("s15-transfer-input")).toHaveValue("");
    await start();
    bank.devnet = true;
    await page.evaluate(key => {
      const state = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(key, JSON.stringify({ ...state, network: "devnet" }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, STORAGE_KEY);
    await expect(sheet(page)).toHaveCount(0);
    resume();
    await open(page);
    await expect(sheet(page)).toContainText("Devnet");
    await expect(current(page)).toHaveCount(0);
    await page.getByTestId("s15-transfer-recent").click();
    await expect(current(page).getByRole("link")).toHaveAttribute("href",
      "https://explorer.solana.com/tx/" + signature(1) + "?cluster=devnet");
    await expect(current(page).getByTestId("s15-transfer-net-amount")).toHaveText("+0.000000001 SOL");
  } finally {
    resume();
  }
});

test("an unpaired network offers setup guidance without a history request", async ({ page }) => {
  const bank = await boot(page, { noPair: true });
  await open(page);
  await expect(sheet(page).getByRole("alert")).toContainText("two independent RPC providers");
  await expect(page.getByTestId("s15-transfer-input")).toHaveCount(0);
  expect(bank.calls).toEqual([]);
});
test("finalized SOL change distinguishes a one-lamport gain, a failed transaction and zero movement", async ({ page }) => {
  const bank = await boot(page, { filter: 0 });
  const huge = 9_007_199_254_740_993n;
  const first = solChange(vault(0), huge, 1n);
  const failed = solChange(vault(0), huge, 2n, 2);
  failed.meta.err = "Invalid";
  const zero = solChange(vault(0), huge, 3n, 3);
  zero.meta.postBalances[1] = huge;
  zero.meta.innerInstructions.push({ index: 0, instructions: [zero.transaction.message.instructions[0]] });
  bank.rows = [first, failed, zero];
  await open(page);
  await sheet(page).getByTestId("s15-transfer-recent").click();
  const records = current(page).getByTestId("s15-transfer-record");
  const net = records.nth(0).getByTestId("s15-transfer-net");
  await expect(records).toHaveCount(3);
  await expect(net.getByTestId("s15-transfer-net-amount")).toHaveText("+0.000000001 SOL");
  await expect(records.nth(0).getByTestId("s15-transfer-amount")).toHaveText("0.000000001 SOL");
  await expect(records.nth(1).getByTestId("s15-transfer-net-amount")).toHaveCount(0);
  await expect(records.nth(1)).toContainText("transaction failed");
  await expect(records.nth(2)).toContainText("Balance unchanged");
  await expect(records.nth(2).getByTestId("s15-transfer-net-amount")).toHaveText("0 SOL");
  await expect(records.nth(2).getByTestId("s15-transfer-amount")).toHaveCount(0);
  const disclosure = net.locator("summary");
  if (test.info().project.name === "phone") await disclosure.tap();
  else {
    await disclosure.focus();
    await page.keyboard.press("Enter");
  }
  await expect(net.getByTestId("s15-transfer-net-raw")).toBeVisible();
  await expect(net.locator("dd")).toHaveText(["9007199254740993", "9007199254740994", "+1"]);
  await expect(net).toContainText(vault(0));
  await expectReadable(sheet(page));
  expect(bank.calls).toHaveLength(10);
});

test("paired v0 inner gain stays scoped to the selected token account without inventing a transfer", async ({ page }) => {
  const bank = await boot(page, { filter: 1, dark: true });
  bank.rows = [innerToken(vault(1))];
  await open(page);
  await page.getByTestId("s15-transfer-tokens").click();
  await page.getByTestId("s15-transfer-token").selectOption(TOKEN);
  const input = page.getByTestId("s15-transfer-input");
  await input.fill(signature(3));
  await input.press("Enter");
  const net = current(page).getByTestId("s15-transfer-net");
  await expect(net.getByTestId("s15-transfer-net-amount")).toHaveText("+1.000001 tokens");
  await expect(current(page).getByTestId("s15-transfer-amount")).toHaveCount(0);
  await expect(current(page).getByTestId("s15-transfer-direction")).toHaveCount(0);
  await expect(current(page)).not.toContainText(OTHER);
  await expect(current(page)).not.toContainText("SPOOF");
  await expect(current(page)).toContainText("address lookups");
  await net.locator("summary").click();
  await expect(net.locator("dd")).toHaveText(["9007199254740993", "9007199255740994", "+1000001"]);
  await expect(net).toContainText(TOKEN);
  await expectReadable(sheet(page));
  expect(bank.calls.map(c => c.method)).toEqual(["getGenesisHash", "getGenesisHash", "getGenesisHash", "getGenesisHash", "getTransaction", "getTransaction"]);
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage]))).not.toContain(signature(3));
  const disagreement = innerToken(vault(1));
  disagreement.meta.postTokenBalances[0]!.uiTokenAmount.amount = "9007199255740995";
  bank.secondary = disagreement;
  await page.getByTestId("s15-transfer-refresh").click();
  await expect(current(page)).toContainText("disagree");
  await expect(current(page).getByTestId("s15-transfer-net-amount")).toHaveCount(0);
  await expect(sheet(page).getByTestId("s15-transfer-earlier").getByTestId("s15-transfer-net")).toBeHidden();
  await page.getByTestId("s15-transfer-token").selectOption(key(13));
  await expect(sheet(page).getByTestId("s15-transfer-net")).toHaveCount(0);
  await expect(page.getByTestId("s15-transfer-input")).toHaveValue("");
});

test("credit differs from instruction, absent token rows are explicit and duplicate or changed identities are unusable", async ({ page }, info) => {
  const bank = await boot(page, { filter: 1, program: TOKEN_2022_PROGRAM });
  if (info.project.name === "phone") await page.setViewportSize({ width: 320, height: 720 });
  const normal = tokenChange(vault(1), 0n, 999_999n, TOKEN_2022_PROGRAM);
  bank.rows = [normal];
  await open(page);
  await page.getByTestId("s15-transfer-tokens").click();
  await page.getByTestId("s15-transfer-token").selectOption(TOKEN);
  await page.getByTestId("s15-transfer-recent").click();
  const amount = current(page).getByTestId("s15-transfer-net-amount");
  await expect(amount).toHaveText("+0.999999 tokens");
  await expect(current(page).getByTestId("s15-transfer-direction")).toHaveText("Incoming instruction");
  await expect(current(page).getByTestId("s15-transfer-amount")).toHaveText("1.000001 tokens");
  await current(page).locator("summary").click();
  await expect(current(page).locator("dd")).toHaveText(["0", "999999", "+999999"]);
  await expectReadable(sheet(page));
  for (const [patch, reason] of [
    [{ preTokenBalances: [] }, "No starting balance"],
    [{ postTokenBalances: [] }, "No ending balance"],
    [{ preTokenBalances: [...normal.meta.preTokenBalances, ...normal.meta.preTokenBalances] }, "incomplete or invalid"],
    [{ postTokenBalances: [{ ...normal.meta.postTokenBalances[0], owner: vault(0) }] }, "could not be matched"],
  ] as const) {
    const variant = { ...normal, meta: { ...normal.meta, ...patch } };
    bank.rows = [variant];
    await current(page).getByTestId("s15-transfer-refresh").click();
    await expect(current(page).getByTestId("s15-transfer-net-unknown")).toContainText(reason);
    await expect(amount).toHaveCount(0);
    await expect(current(page).getByTestId("s15-transfer-amount")).toHaveText("1.000001 tokens");
  }
});

test("a complex token debit is signed exactly without inferring a recipient or fee", async ({ page }) => {
  const bank = await boot(page, { filter: 0 });
  const row = innerToken(vault(0));
  const entry = row.meta.preTokenBalances[1]!;
  row.meta.postTokenBalances = [{ ...entry, uiTokenAmount: { ...entry.uiTokenAmount, amount: "9007199254740992" } }];
  bank.rows = [row];
  await open(page);
  await page.getByTestId("s15-transfer-tokens").click();
  await page.getByTestId("s15-transfer-token").selectOption(TOKEN);
  await page.getByTestId("s15-transfer-recent").click();
  await expect(current(page).getByTestId("s15-transfer-net-amount")).toHaveText("−0.000001 tokens");
  await expect(current(page)).toContainText("Balance decreased");
  await expect(current(page)).not.toContainText(OTHER);
  await expect(current(page)).not.toContainText("Outgoing instruction");
});
test("changing the vault route clears measured amounts, signatures and pending reads", async ({ page }) => {
  const bank = await boot(page, { filter: 0 });
  bank.rows = [solChange(vault(0), 300n, 22n)];
  await open(page);
  await page.getByTestId("s15-transfer-input").fill(signature(1));
  await page.getByTestId("s15-transfer-check").click();
  await expect(current(page).getByTestId("s15-transfer-net-amount")).toHaveText("+0.000000022 SOL");
  bank.fault = "paused";
  try {
    await current(page).getByTestId("s15-transfer-refresh").click();
    await expect.poll(() => typeof bank.resume).toBe("function");
    await page.evaluate(() => {
      history.pushState(history.state, "", location.pathname + "?vault=1");
      window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    });
    await expect(sheet(page).getByTestId("s15-transfer-fixed")).toContainText("Vault 1");
  } finally {
    bank.fault = "none";
    bank.resume?.();
  }
  await expect(page.getByTestId("s15-transfer-input")).toHaveValue("");
  await expect(current(page)).toHaveCount(0);
  await expect(sheet(page).getByTestId("s15-transfer-earlier")).toHaveCount(0);
  await expect(sheet(page)).not.toContainText(signature(1));
  await expect(sheet(page)).not.toContainText(vault(0));
});
