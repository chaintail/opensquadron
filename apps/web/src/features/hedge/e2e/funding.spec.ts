/** Local, read-only planner. The wallet refuses every request, no signing capability. */
import { expect, test, type Page } from "@playwright/test";
import type { ValuedBalance } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import { phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { makeSplTokenAccount, makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { walletInit, type WalletControl } from "../../send/check/fakeWallet.ts";
import type { FixtureSteering } from "../engine/fixture.ts";
import { ledgerData } from "../ledger.ts";

const { snapshot, overview } = ledgerData();
const zero = snapshot.vaults[0]!.address;
const seven = vaultPda(snapshot.multisig, 7);
const mint = overview.balances[1]!.asset.mint;
const ata = associatedTokenAddress(zero, mint, TOKEN_PROGRAM);
const member = snapshot.members[0]!.key;

type State = Window & { __sendWallet: WalletControl; __s20FixtureChain: FixtureSteering };
type Case = { solInSeven?: boolean; usdc?: string | null; elsewhere?: string; split?: string; source?: string;
  age?: number; disagree?: boolean; watch?: boolean; host?: boolean; scenario?: string; margin?: bigint };

function token(amount: string) {
  return makeSplTokenAccount(ata, mint, zero, BigInt(amount), snapshot.slot);
}
async function open(page: Page, input: Case) {
  const vaults = [{ index: 0, address: zero }, { index: 7, address: seven }];
  const balances: ValuedBalance[] = [];
  const accounts: NonNullable<FixtureSteering["accounts"]> = {};
  for (const { index, address } of vaults) {
    const amount = !!index === !!input.solInSeven ? "1997600000" : "0";
    balances.push({ owner: address, holder: "vault", vaultIndex: index, asset: { mint: "SOL", decimals: 9 }, amount });
    accounts[address] = { address, owner: "1".repeat(32), lamports: amount, dataB64: "", slot: snapshot.slot, executable: false };
  }
  for (const [vaultIndex, amount] of [[0, input.usdc], [0, input.split], [7, input.elsewhere]] as const) {
    if (amount) balances.push({ owner: vaultIndex ? seven : zero, holder: "vault", vaultIndex, asset: { mint, decimals: 6 }, amount });
  }
  const amount = input.source ?? input.usdc;
  accounts[ata] = amount ? token(amount) : null;
  if (input.margin !== undefined) {
    const address = phoenixTraderAddress(zero, 0, 0);
    accounts[address] = makeTraderAccount({ address, authority: zero, collateralQuoteLots: input.margin,
      positions: [{ assetId: 1, baseLotPosition: -2n, virtualQuoteLotPosition: 100n, cumulativeFundingSnapshot: 0n }] });
  }
  if (!input.watch) await page.addInitScript(walletInit, { address: member, refuse: true });
  await page.addInitScript(({ holdings, chain, watch }) => {
    if (!watch) localStorage.setItem("opensquadron.wallet.v1", JSON.stringify("Solflare"));
    Object.assign(window, { __s20Holdings: holdings, __s20FixtureChain: chain });
  }, { holdings: { balances, vaults, age: input.age }, chain: { accounts, reads: [], quotes: [], disagree: input.disagree }, watch: input.watch });
  const path = "/src/features/hedge/e2e/harness.html?case=" + (input.scenario ?? "funds");
  await page.goto(path + (input.host ? "&hosted&theme=night" : ""));
  await expect(page.getByTestId("s20-ratio-value")).toHaveText("50%");
  await expect(page.getByTestId("s20-result-notional")).toHaveAttribute("aria-label", "$130.00");
  await expect(page.getByTestId("s20-result-collateral")).toHaveText("43.50 USDC");
}

test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
});

test.afterEach(async ({ page }) => {
  expect(await page.evaluate(() => (window as unknown as State).__sendWallet?.calls ?? 0)).toBe(0);
});

const quotes = (page: Page) => page.evaluate(() => (window as unknown as State).__s20FixtureChain.quotes);
test("a member with USDC only in Vault 7 sees a blocked plan before the first quote", async ({ page }) => {
  await open(page, { usdc: null, elsewhere: "59844000", host: true });
  await expect(page.getByTestId("s20-funding-reason")).toContainText("no associated USDC account");
  await expect(page.getByTestId("s20-source")).toContainText("Vault 7 holds 59.844 USDC");
  await expect(page.getByTestId("s20-create")).toBeDisabled();
  await expect(page.getByRole("link", { name: "View assets" })).toHaveAttribute("href", `/s/${snapshot.multisig}/assets?vault=0`);
  await page.getByRole("button", { name: "Refresh balances" }).press("Enter");
  await expect.poll(() => page.evaluate(() => (window as unknown as State).__s20FixtureChain.reads?.length)).toBe(2);
  expect(await quotes(page)).toEqual([]);
});

test("native SOL in Vault 7 and the exact collateral in Vault 0 reach a verified unsigned review", async ({ page }) => {
  await open(page, { solInSeven: true, usdc: "43500000" });
  await expect(page.getByTestId("s20-tracked")).toContainText("Vault 0 · 0 SOL");
  await expect(page.getByTestId("s20-tracked")).toContainText("Vault 7 · 1.9976 SOL");
  await expect(page.getByTestId("s20-source")).toContainText("Associated USDC account · 43.5 USDC");
  await expect(page.getByTestId("s20-source")).toContainText("no SOL for any account rent");
  await expect(page.getByTestId("s20-create")).toBeEnabled();
  expect(await quotes(page)).toEqual(["jupiter"]);
  expect(await page.evaluate(() => (window as unknown as State).__s20FixtureChain.reads)).toEqual([[phoenixTraderAddress(zero, 0, 0), ata]]);
  await page.getByTestId("s20-create").click();
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  await expect(page.getByTestId("s20-sign")).toContainText("43.5 USDC");
  await expect(page.getByTestId("s20-sign")).toContainText("130 USD");
});

test("a split account one millionth short cannot use other USDC or blur the what-if amount", async ({ page }) => {
  await open(page, { solInSeven: true, usdc: "43499999", split: "60000000" });
  await expect(page.getByTestId("s20-source")).toContainText("60 USDC outside this account");
  await expect(page.getByTestId("s20-funding-reason")).toContainText("0.000001 more USDC");
  await expect(page.getByTestId("s20-create")).toBeDisabled();
  await page.getByTestId("s20-exposure-edit").press("Enter");
  const field = page.getByRole("textbox", { name: "SOL held, what-if amount" });
  await field.fill("0.999999999");
  await field.press("Enter");
  await expect(page.getByTestId("s20-exposure")).toContainText("0.999999999");
  await expect(page.getByTestId("s20-tracked")).toContainText("Actual holdings · 1.9976 SOL");
  await expect(page.getByTestId("s20-create")).toHaveCount(0);
  await page.getByRole("button", { name: "Reset", exact: true }).press("Enter");
  await expect(page.getByTestId("s20-funding-reason")).toContainText("0.000001 more USDC");
  expect(await quotes(page)).toEqual([]);
});

test("a live zero, an overview conflict and provider disagreement never promote an old source", async ({ page }) => {
  await open(page, { usdc: "0" });
  await expect(page.getByTestId("s20-source")).toContainText("Associated USDC account · 0 USDC");
  await expect(page.getByTestId("s20-funding-reason")).toContainText("43.5 more USDC");
  await page.evaluate(({ account, ata }) => {
    (window as unknown as State).__s20FixtureChain.accounts![ata] = account;
  }, { account: token("50000000"), ata });
  const refresh = page.getByRole("button", { name: "Refresh balances" });
  await refresh.click();
  await expect(page.getByTestId("s20-funding-reason")).toContainText("changed or disagree");
  await page.evaluate(() => { (window as unknown as State).__s20FixtureChain.disagree = true; });
  await refresh.click();
  await expect(page.getByTestId("s20-funding-reason")).toContainText("two providers disagree");
  await expect(page.getByTestId("s20-source")).not.toContainText("50 USDC");
  await expect(page.getByTestId("s20-create")).toBeDisabled();
  expect(await quotes(page)).toEqual([]);
});

test("an expired overview remains a watch-only preview", async ({ page }) => {
  await open(page, { usdc: "50000000", age: 61_000, watch: true });
  await expect(page.getByTestId("s20-watch")).toBeVisible();
  await expect(page.getByTestId("s20-funding-reason")).toContainText("expired");
  await expect(page.getByTestId("s20-tracked")).toContainText("Last recorded SOL");
  expect(await quotes(page)).toEqual([]);
});

test("loss of paired evidence removes the open review without a wallet prompt", async ({ page }) => {
  await page.clock.install();
  await open(page, { usdc: "43500000" });
  await page.getByTestId("s20-create").click();
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  await expect(page.getByTestId("s20-order")).toBeVisible();
  await page.evaluate(() => { (window as unknown as State).__s20FixtureChain.disagree = true; });
  await page.clock.fastForward(46_000);
  // Sheet keeps its closed dialog mounted. Its old order must disappear and
  // the remaining placeholder hold must be both inaccessible and disabled.
  await expect(page.getByTestId("s20-order")).toHaveCount(0);
  await expect(page.getByTestId("s20-sign")).toBeHidden();
  await expect(page.getByTestId("s20-hold")).toBeDisabled();
  await expect(page.getByRole("button", { name: /Hold to create proposal/ })).toHaveCount(0);
  await expect(page.getByTestId("s20-funding-reason")).toContainText("two providers disagree");
  await expect(page.getByTestId("s20-create")).toBeDisabled();
});

test("Phoenix setup stays available to a member whose Vault 0 has no USDC account", async ({ page }) => {
  await open(page, { usdc: null, scenario: "phoenix-setup" });
  await expect(page.getByTestId("s20-funding-reason")).toContainText("no associated USDC account");
  await page.getByTestId("s20-venue-phoenix-setup").click();
  await expect(page.getByTestId("s20-setup-start")).toBeVisible();
  expect(await quotes(page)).toEqual([]);
});

test("Phoenix distinguishes additional collateral from a shortfall in Vault 0", async ({ page }) => {
  await open(page, { usdc: "10000000", margin: 32_999_999n, scenario: "phoenix-ready" });
  await page.getByTestId("s20-venue-phoenix-use").click();
  const panel = page.getByTestId("s20-source");
  await expect(panel).toContainText("Shared collateral · 32.999999 USD");
  await expect(panel).toContainText("Other positions use this account");
  await expect(panel).toContainText("Free margin is unknown");
  await expect(panel).toContainText("Separate deposit needed · 10.500001 USDC");
  await expect(page.getByTestId("s20-funding-reason")).toContainText("0.500001 more USDC");
  await expect(page.getByTestId("s20-create")).toBeDisabled();
  expect(await quotes(page)).toEqual([]);
  await page.addStyleTag({ content: ".s20-funds,.s20-funds * {font-size: 1.25rem !important}" });
  expect(await panel.evaluate(el => [document.documentElement.scrollWidth <= innerWidth,
    [el, ...el.querySelectorAll("p")].every(e => e.scrollWidth <= e.clientWidth + 1)])).toEqual([true, true]);
});

test("existing Phoenix collateral needs no extra deposit or associated USDC account", async ({ page }) => {
  await open(page, { usdc: null, margin: 50_000_000n, scenario: "phoenix-ready" });
  await page.getByTestId("s20-venue-phoenix-use").click();
  await expect(page.getByTestId("s20-source")).toContainText("No additional deposit");
  await expect(page.getByTestId("s20-create")).toBeEnabled();
  expect(await quotes(page)).toEqual(["phoenix"]);
});
