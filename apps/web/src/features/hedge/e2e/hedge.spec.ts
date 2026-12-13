/**
 * WEB-09 acceptance, on the offline page (the ledger data set of ../ledger.ts, fixture chain):
 * - ratio 50% gives the short notional `@opensquadron/risk` computes;
 * - the proposal the planner builds decodes to the planned `perp.open`.
 */
import { expect, test } from "@playwright/test";
import { VersionedTransaction } from "@solana/web3.js";
import { makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { calculateHedgeNotional, compare, divide, multiply } from "@opensquadron/risk";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import { usd } from "@opensquadron/ui-web";
import { decodeVaultMessage } from "../engine/build.ts";
import { LEDGER, ledgerData } from "../ledger.ts";
import { injectWallet } from "./wallet.ts";

test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
});

const HARNESS = "/src/features/hedge/e2e/harness.html";
const MEMBER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";

/** What risk computes for a ratio: the theoretical short, sized in 0.01 SOL steps at the mark. */
function riskNotional(ratio: string): string {
  const theoretical = calculateHedgeNotional(multiply(LEDGER.heldSol, LEDGER.price), ratio);
  return multiply(divide(theoretical, LEDGER.price, { places: 2, rounding: "halfEven" }), LEDGER.price);
}

async function setRatio(page: import("@playwright/test").Page, value: number) {
  const input = page.getByTestId("s20-ratio-input");
  await input.fill(String(value));
  // A key press and release commits the value the way the keyboard does.
  await input.press(value > 0 ? "ArrowLeft" : "ArrowRight");
  await input.press(value > 0 ? "ArrowRight" : "ArrowLeft");
}

test("ratio 50% gives the short notional risk computes", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(HARNESS);
  await expect(page.getByTestId("s20")).toBeVisible();
  await setRatio(page, 30);
  await expect(page.getByTestId("s20-result-notional")).toHaveAttribute("aria-label", usd(riskNotional("30"), "halfEven"));
  await setRatio(page, 50);
  await expect(page.getByTestId("s20-ratio-value")).toHaveText("50%");
  const expected = usd(riskNotional("50"), "halfEven");
  expect(expected).toBe("$130.00");
  await expect(page.getByTestId("s20-result-notional")).toHaveAttribute("aria-label", expected);
  await expect(page.getByTestId("s20-result-collateral")).toHaveText("43.50 USDC");
  await expect(page.getByTestId("s20-result-leverage")).toHaveText("2.99x");
  await expect(page.getByTestId("s20-result-carry")).toHaveText("−$13.52 yearly");
  await expect(page.getByTestId("s20-result-remaining")).toHaveText("0.9976 SOL");
  await expect(page.getByTestId("s20-scenario--50")).toContainText("−$64.84");
  await expect(page.getByTestId("s20-scenario--50")).toContainText("−$129.84");
});

test("ratio 0% proposes nothing", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(HARNESS);
  await setRatio(page, 0);
  const create = page.getByTestId("s20-create");
  await expect(create).toHaveText("Pick a ratio above 0%");
  await expect(create).toBeDisabled();
});

test("only a venue that can close looks ready", async ({ page }) => {
  await page.goto(HARNESS);
  await expect(page.getByTestId("s20-venue-jupiter-status")).toHaveText("Ready");
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Trading unavailable");
  await expect(page.getByTestId("s20-venue-percolator-status")).toHaveText("Markets closed");
  await expect(page.getByTestId("s20-watch")).toBeVisible();
});

test("the built proposal decodes to the planned perp.open", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(HARNESS);
  await setRatio(page, 50);
  const notional = await page.getByTestId("s20-result-notional").getAttribute("aria-label");
  const create = page.getByTestId("s20-create");
  await expect(create).toBeEnabled();
  await create.click();
  const hold = page.getByTestId("s20-hold");
  await expect(hold).toBeEnabled();
  await expect(page.getByTestId("s20-sign")).toContainText("Checked on this device");
  await hold.hover();
  await page.mouse.down();
  await page.waitForTimeout(1500);
  await page.mouse.up();
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #3 created");

  const signed = await page.evaluate(() => (window as unknown as { __s20Signed: string[] }).__s20Signed);
  expect(signed).toHaveLength(1);
  const tx = VersionedTransaction.deserialize(Buffer.from(signed[0]!, "base64"));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const create_ = tx.message.compiledInstructions.find((ix) =>
    keys[ix.programIdIndex] === SQUADS_PROGRAM_ID && squadsInstructionName(Uint8Array.from(ix.data)) === "vault_transaction_create");
  expect(create_).toBeDefined();
  const data = Buffer.from(create_!.data);
  // vault_transaction_create args: vault index u8, ephemeral signers u8, transaction message Vec<u8>, memo
  expect(data[8]).toBe(0);
  const length = data.readUInt32LE(10);
  const actions = decodeVaultMessage(Uint8Array.from(data.subarray(14, 14 + length)));
  expect(actions).toHaveLength(1);
  const open = actions[0]!;
  expect(open.kind).toBe("perp.open");
  if (open.kind !== "perp.open") return;
  expect(open.venue).toBe("jupiter");
  expect(open.market).toBe("SOL");
  expect(open.side).toBe("short");
  expect(compare(open.sizeUsd!, riskNotional("50"))).toBe(0);
  expect(usd(open.sizeUsd!, "halfEven")).toBe(notional);
  expect(open.collateral?.asset.symbol).toBe("USDC");
  expect(compare(open.collateral!.amount, "43.5")).toBe(0);
  expect(tx.message.compiledInstructions.some(ix => squadsInstructionName(Uint8Array.from(ix.data)) === "proposal_approve")).toBe(false);
  await page.getByRole("button", { name: "Review proposal #3" }).click();
  await page.waitForURL(/\/proposals\/3$/);
});

test("a refused build shows why and offers nothing to sign (QA-03a MEDIUM-3a)", async ({ page }) => {
  await injectWallet(page, MEMBER);
  // Another proposal lands between the planner's read and the build: the device check refuses.
  await page.addInitScript(() => { (globalThis as { __s20FixtureChain?: unknown }).__s20FixtureChain = { raceIndex: true }; });
  await page.goto(HARNESS);
  await setRatio(page, 50);
  const create = page.getByTestId("s20-create");
  await expect(create).toBeEnabled();
  await create.click();
  const refused = page.getByTestId("s20-sign-refused");
  await expect(refused).toBeVisible();
  await expect(refused).toContainText("Nothing to sign.");
  await expect(refused).not.toHaveText("Nothing to sign.");
  await expect(page.getByTestId("s20-hold")).toHaveCount(0);
});

test("FIX-S20: a venue whose market read failed and an unpriced token never block the planner", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(`${HARNESS}?case=venue-down`);
  await expect(page.getByTestId("s20-exposure")).toBeVisible();
  await expect(page.getByTestId("s20-error")).toHaveCount(0);
  await expect(page.getByTestId("s20-exposure")).toContainText("1.9976");
  await setRatio(page, 50);
  await expect(page.getByTestId("s20-result-notional")).toHaveAttribute("aria-label", usd(riskNotional("50"), "halfEven"));
  // The venue that did not answer shows a dash, not a stand-in that never resolves.
  const percolator = page.getByTestId("s20-venue-percolator");
  const row = page.locator("tr", { has: page.getByTestId("s20-venue-percolator") });
  const scope = (await row.count()) > 0 ? row : percolator;
  await expect(scope).toContainText("—");
  await expect(scope.locator("[aria-busy=true]")).toHaveCount(0);
  await expect(page.getByTestId("s20-venue-percolator-status")).toHaveText("Markets closed");
  await expect(page.locator('[data-testid="s20-scenario"] [aria-busy=true]')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath(`S20-${page.viewportSize()!.width}-venue-down.png`), fullPage: true });
});

test("FIX-S20: each venue's status word and reason fit inside the venues card", async ({ page }) => {
  await page.goto(HARNESS);
  await expect(page.getByTestId("s20-venue-percolator-status")).toHaveText("Markets closed");
  // Percolator's settled Round 4 markets: the plain reason sits inside its row, and the old close claim is gone.
  const percRow = page.locator("tr", { has: page.getByTestId("s20-venue-percolator") });
  const percScope = (await percRow.count()) > 0 ? percRow : page.getByTestId("s20-venue-percolator");
  await expect(percScope).toContainText("Percolator settled its Round 4 markets. The app does not read Round 5 yet.");
  await expect(percScope).toContainText("Experimental");
  await expect(percScope).not.toContainText("A direct close works");
  await expect(page.getByTestId("s20-venue-jupiter")).toContainText("Jupiter Perps");
  await expect(page.locator("[data-testid^=s20-venue-] [aria-busy=true]")).toHaveCount(0);
  const desktop = (await page.locator(".s20-vtable").count()) > 0;
  const box = desktop ? page.locator(".s20-vtable .os-table-wrap") : page.locator(".s20-vcards");
  const geometry = await box.evaluate((el) => {
    const edge = el.getBoundingClientRect();
    const items = [...el.querySelectorAll<HTMLElement>("[data-testid$=-status], .s20-why, .s20-vc > .os-t-caption")].map((n) => {
      const r = n.getBoundingClientRect();
      return { text: n.textContent ?? "", left: r.left, right: r.right, clipped: n.scrollWidth > n.clientWidth + 1 };
    });
    return { left: edge.left, right: edge.right, scroll: el.scrollWidth, client: el.clientWidth, items };
  });
  console.log(`S20 venues ${page.viewportSize()!.width}px: ${JSON.stringify(geometry)}`);
  expect(geometry.scroll, "the venue table needs no sideways scroll").toBeLessThanOrEqual(geometry.client + 1);
  expect(geometry.items.length).toBeGreaterThanOrEqual(3);
  for (const item of geometry.items) {
    expect(item.clipped, `"${item.text}" is cut`).toBe(false);
    expect(item.right, `"${item.text}" runs past the card`).toBeLessThanOrEqual(geometry.right + 0.5);
    expect(item.left).toBeGreaterThanOrEqual(geometry.left - 0.5);
  }
  await page.locator('[data-testid="s20-h-venues"], #s20-h-venues').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath(`S20-${page.viewportSize()!.width}-venues.png`), fullPage: true });
});

test("Phoenix ready: its row can be chosen and the result follows it", async ({ page }) => {
  await injectWallet(page, MEMBER);
  const authority = ledgerData().snapshot.vaults[0]!.address;
  const address = phoenixTraderAddress(authority, 0, 0);
  await page.addInitScript(account => {
    Object.assign(window, { __s20FixtureChain: { accounts: { [account.address]: account } } });
  }, makeTraderAccount({ address, authority, collateralQuoteLots: 50_000_000n }));
  await page.goto(`${HARNESS}?case=phoenix-ready`);
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Ready");
  await setRatio(page, 50);
  const line = page.getByTestId("s20-result-venue");
  await expect(line).toContainText("at Jupiter Perps");
  await expect(page.getByTestId("s20-venue-jupiter-in-use")).toBeVisible();
  await page.getByTestId("s20-venue-phoenix-use").click();
  await expect(line).toContainText("at Phoenix");
  await expect(page.getByTestId("s20-venue-phoenix-in-use")).toBeVisible();
  await expect(page.getByTestId("s20-venue-jupiter-use")).toBeVisible();
  await expect(page.getByTestId("s20-create")).toBeEnabled();
  await page.getByTestId("s20-venue-jupiter-use").click();
  await expect(line).toContainText("at Jupiter Perps");
});

test("Phoenix registered without a trader account: a member can set it up", async ({ page }) => {
  await injectWallet(page, MEMBER);
  await page.goto(`${HARNESS}?case=phoenix-setup`);
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Needs setup");
  await expect(page.getByTestId("s20-venue-phoenix-use")).toHaveCount(0);
  await expect(page.getByTestId("s20-result-venue")).toContainText("at Jupiter Perps");
  const setup = page.getByTestId("s20-venue-phoenix-setup");
  await expect(setup).toHaveText("Set up Phoenix");
  await setup.click();
  await expect(page.getByTestId("s20-setup")).toContainText("Register Vault 0 as a Phoenix trader");
  await expect(page.getByTestId("s20-setup-start")).toBeEnabled();
});

test("Phoenix setup is offered to a member who can only vote, with no proposal to create", async ({ page }) => {
  // The fixture's third member votes and executes but cannot initiate; the registration needs no proposal.
  await injectWallet(page, "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58");
  await page.goto(`${HARNESS}?case=phoenix-setup`);
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Needs setup");
  await expect(page.getByTestId("s20-create")).toHaveCount(0);
  await page.getByTestId("s20-venue-phoenix-setup").click();
  await expect(page.getByTestId("s20-setup-start")).toBeEnabled();
});

test("Phoenix setup is not offered to watch-only", async ({ page }) => {
  await page.goto(`${HARNESS}?case=phoenix-setup`);
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Needs setup");
  await expect(page.getByTestId("s20").getByText("Vault 0 needs a Phoenix trading account.", { exact: false }).first()).toBeVisible();
  await expect(page.getByTestId("s20-venue-phoenix-setup")).toHaveCount(0);
});
