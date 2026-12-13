import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { multisigPda, vaultPda } from "@opensquadron/squads";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { createFixtureData, FIXTURE_MULTISIG, FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { MINT, OTHER, TOKEN, key, reference, settings, signature, sol, token, type RawRecord } from "./vaultSource.ts";

const snapshot = createFixtureData().snapshot;
const multisig = multisigPda(snapshot.createKey);
const vault = (index: number) => vaultPda(multisig, index);
const watch = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const opener = (page: Page) => page.getByTestId("s15-vault-transfers");
const sheet = (page: Page) => page.getByRole("dialog", { name: "Vault transfers" });
const current = (page: Page) => page.getByTestId("s15-transfer-current");

type Fault = "none" | "different" | "missing" | "network" | "malformed" | "short-list" | "paused";
type Bank = {
  calls: { method: string; params: unknown[] }[]; rows: RawRecord[]; fault: Fault; devnet: boolean;
  resume?: () => void;
};

async function boot(page: Page, options: { filter?: number; dark?: boolean; noPair?: boolean } = {}) {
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
          const accounts = ["${TOKEN}", "${key(13)}"].map(address => ({ ...row, tokenAccount: { address, program: "${TOKEN_PROGRAM}",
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
        : bank.fault === "different" && secondary ? { ...row, blockTime: 99 } : row;
      if (bank.fault === "paused") await new Promise<void>(resolve => { bank.resume = resolve; });
    } else return route.abort();
    await route.fulfill({ headers, json: { jsonrpc: "2.0", id, result } }).catch(() => undefined);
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
