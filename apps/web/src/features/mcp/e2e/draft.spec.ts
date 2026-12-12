import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { vaultPda } from "@opensquadron/squads";
import { draftPath } from "@opensquadron/contracts/agentic";
import type { DraftRequest } from "@opensquadron/contracts/agentic";
import { open } from "../../connect/e2e/harness/open.ts";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };

const multisig = snapshot.multisig;
const recipient = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const transfer: DraftRequest = { tool: "draft_transfer", args: { multisig, mint: "SOL", to: recipient, amount: "0.01", memo: "Team lunch" } };
const swap: DraftRequest = { tool: "draft_swap", args: { multisig, sellMint: usdc, buyMint: "SOL", sellAmount: "2.00", maxSlippageBps: 50 } };
const url = (request: DraftRequest, expiry = Date.now() + 180_000) => draftPath(multisig, request) + "&expiresAt=" + expiry;
const root = "/s/" + multisig;
// This historical snapshot predates the protocol's exact vault derivation.
// Use real PDAs for the positive path and keep the untouched recording as a control.
async function withVaults(page: Page) {
  const vaults = Object.fromEntries(snapshot.vaults.map(v => [v.index, vaultPda(multisig, v.index)]));
  await page.route(/\/connect\/e2e\/harness\/scenarios\.ts(\?.*)?$/, route => route.fulfill({
    contentType: "text/javascript",
    body: `
      import { createFixtureProvider, createFixtureData } from "/src/data/fixture/index.ts";
      export function createScenarioProvider() {
        const data = createFixtureData();
        const addresses = ${JSON.stringify(vaults)};
        for (const vault of data.snapshot.vaults) vault.address = addresses[vault.index];
        for (const row of data.overview.balances) if (row.holder === "vault") row.owner = addresses[row.vaultIndex];
        return createFixtureProvider(data);
      }
    `,
  }));
}

async function privateState(page: Page) {
  const state = await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]));
  expect(state).not.toContain("expiresAt=");
  expect(state).not.toContain("#d=");
  expect(state).not.toContain("Team lunch");
  expect(state).not.toContain(encodeURIComponent("Team lunch"));
}

for (const [request, step, id] of [[transfer, "send", "s07-draft"], [swap, "swap", "swap-draft"]] as const) {
  test(step + " opens the exact draft once, without a wallet prompt or disclosure in a request", async ({ page }) => {
    const target = url(request);
    const sent: string[] = [];
    page.on("request", r => {
      const u = new URL(r.url());
      sent.push(u.pathname + u.search + (r.postData() ?? ""));
    });
    await withVaults(page);
    await open(page, target);
    const card = page.getByTestId(id);
    await expect(card).toBeVisible();
    expect(new URL(page.url()).pathname + new URL(page.url()).hash).toBe(target.replace("/draft#", "/" + step + "#"));
    await expect(card.getByRole("button", { name: "Use these details" })).toBeEnabled();
    await expect(card).toContainText(request.tool === "draft_transfer" ? "Team lunch" : "2.00 USDC");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await privateState(page);
    await card.getByRole("button", { name: "Use these details" }).click();
    await expect(page).toHaveURL(root + "/" + step);
    await expect(card).toHaveCount(0);
    await privateState(page);
    expect(sent.join("\n")).not.toContain(target.split("#d=")[1]!.split("&")[0]!);
    expect(sent.join("\n")).not.toContain("Team lunch");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}

test("swap review stops when the vault does not derive from the selected squadron", async ({ page }) => {
  await open(page, url(swap));
  const card = page.getByTestId("swap-draft");
  await expect(card.getByRole("alert")).toContainText("requested vault is unavailable");
  await expect(card.getByRole("button", { name: "Use these details" })).toHaveCount(0);
  await card.getByRole("button", { name: "Start fresh" }).click();
  await expect(page).toHaveURL(root + "/swap");
  await privateState(page);
});

test("expired, altered, mixed-query and wrong squadron links are discarded in place", async ({ page }) => {
  const valid = url(transfer);
  const targets = [
    url(transfer, Date.now() - 1), valid + "&d=second", valid.replace("/draft#", "/draft?to=extra#"),
    valid.replace(multisig, recipient),
  ];
  await open(page, targets[0]!);
  for (const [i, target] of targets.entries()) {
    if (i) await page.goto(target);
    await expect(page.getByTestId("draft-unavailable")).toContainText("Nothing was submitted");
    await expect.poll(() => new URL(page.url()).search + new URL(page.url()).hash).toBe("");
    await expect(page.getByTestId("s07-draft")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await privateState(page);
  }
});

test("leaving the preview via a shell link clears the history entry and previous-page pointer", async ({ page }) => {
  await withVaults(page);
  await open(page, url(transfer));
  await expect(page.getByTestId("s07-draft")).toBeVisible();
  await page.evaluate(async () => {
    const specifier = "/src/app/router.tsx";
    const { navigate } = await import(/* @vite-ignore */ specifier);
    navigate("/settings");
  });
  await expect(page).toHaveURL("/settings");
  await privateState(page);
  expect(await page.evaluate(() => history.state.osPrev)).toBe(root + "/send");
  await page.goBack();
  await expect(page).toHaveURL(root + "/send");
  await expect(page.getByTestId("s07-draft")).toHaveCount(0);
  await privateState(page);
});
