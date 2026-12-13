/** Walk the mounted client from wallet discovery to an interrupted payment. No signing. */
import { expect, test, type Locator } from "@playwright/test";
import { multisigPda } from "@opensquadron/txcheck";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import {
  AGENT_KEY, CONTROLLER_KEY, FIXTURE_MULTISIG, assertNoHorizontalOverflow,
  bootFixturePage, openFixturePage, walletSignedCount,
} from "./support/page.ts";
import type { WalletBridgeState } from "./support/wallet.ts";

test("a member finds a saved transfer through Activity and cannot repeat it on a network mismatch", async ({ page, hasTouch }) => {
  const app = await bootFixturePage(page, { identity: "wallet", autoConnect: false });
  const rpc = ["https://member-primary.test", "https://member-secondary.test"];
  const genesis = ["5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"];
  const reads: string[] = [];
  for (const [i, url] of rpc.entries()) {
    await page.route(url + "/**", route => {
      if (route.request().method() !== "POST") return route.abort();
      const { method, id } = route.request().postDataJSON();
      reads.push(i + ":" + method);
      if (method !== "getGenesisHash") return route.abort();
      return route.fulfill({ json: { jsonrpc: "2.0", id, result: genesis[i] } });
    });
  }
  await page.addInitScript(([rpcPrimary, rpcSecondary]) => {
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "",
    }));
  }, rpc);

  // Each transition uses the visible control. No deep links or feature harnesses.
  async function activate(control: Locator) {
    await expect(control).toBeVisible();
    await expect(control).toBeEnabled();
    if (hasTouch) return control.tap();
    await control.focus();
    await expect(control).toBeFocused();
    await page.keyboard.press("Enter");
  }
  await openFixturePage(page, "/");
  await expect(page.getByTestId("landing-welcome")).toBeVisible();
  let prompts = 0;
  await page.exposeFunction("__memberPrompt", () => { prompts++; });
  await page.evaluate(() => {
    const w = window as unknown as { __e2eWallet: WalletBridgeState; __memberPrompt(): void };
    Object.defineProperty(w.__e2eWallet, "reject", { get() { w.__memberPrompt(); return true; } });
  });
  await activate(page.getByTestId("landing-connect"));
  await activate(page.getByTestId("s01-wallet-squadron-wallet"));
  await expect(page.getByTestId("s01-key")).toContainText(CONTROLLER_KEY.slice(0, 4));
  const row = page.getByTestId("s01-discovered").getByTestId("s03-row-" + FIXTURE_MULTISIG);
  await activate(row.getByRole("link"));
  await expect(page.getByTestId("s05-metric-threshold")).toContainText("2 of 3");
  await activate(page.getByTestId("s05-members"));
  await expect(page.getByTestId("s12-threshold")).toContainText("2 of 3");
  await expect(page.getByTestId("s12-reject")).toContainText("2 rejections stop");
  await expect(page.getByTestId("s12-member-" + CONTROLLER_KEY + "-you")).toBeVisible();
  await expect(page.getByTestId("s12-member-" + AGENT_KEY + "-agent")).toBeVisible();
  for (const role of ["vote", "execute"]) {
    await expect(page.getByTestId("s12-member-" + AGENT_KEY + "-" + role)).toHaveAttribute("data-on", "false");
  }
  await expect(page.getByTestId("s12-transaction-index")).toHaveText("8");

  // Activity moves the recorded fixture to the real PDA on its local bank. A receipt for
  // the old address or another network must never appear for the derived account.
  const multisig = multisigPda(snapshot.createKey);
  const key = "opensquadron.send.pending.v1:Mainnet:" + multisig;
  const signature = "1".repeat(63) + "2";
  const receipt = JSON.stringify({ index: "5", signature, lastValidBlockHeight: 200 });
  await page.evaluate(({ key, receipt, other }) => {
    localStorage.setItem(key, receipt);
    localStorage.setItem(key.replace("Mainnet", "Devnet"), JSON.stringify({ ...JSON.parse(receipt), index: "8" }));
    localStorage.setItem(other, JSON.stringify({ ...JSON.parse(receipt), index: "6" }));
  }, { key, receipt, other: "opensquadron.send.pending.v1:Mainnet:" + FIXTURE_MULTISIG });
  await activate(page.getByTestId("s12-activity"));
  await expect(page).toHaveURL("/s/" + multisig + "/activity");
  await expect(page.getByTestId("s15-count")).toBeVisible();
  const resume = page.getByTestId("resume-send");
  await expect(resume).toContainText("Proposal #5");
  await expect(resume).toContainText("Status unknown");
  await expect(resume).toHaveAttribute("href", "/s/" + multisig + "/send");
  expect(await resume.evaluate((node, value) => node.outerHTML.includes(value), signature)).toBe(false);
  await activate(resume);
  const status = page.getByTestId("s07-recovery");
  await expect(status).toContainText("proposal #5");
  await expect(page.getByTestId("s07-amount")).toBeDisabled();
  expect(reads).toEqual([]);
  await activate(status.getByRole("button", { name: "Check status" }));
  await expect(status).toContainText("different network");
  await expect(page.getByTestId("s07-create")).toBeDisabled();
  await expect(page.getByTestId("s07-amount")).toBeDisabled();
  await assertNoHorizontalOverflow(page);
  await page.goBack();
  await expect(resume).toContainText("Proposal #5");
  await expect(resume).toContainText("Status unknown");
  expect(await page.evaluate(({ key, receipt }) => localStorage.getItem(key) === receipt, { key, receipt })).toBe(true);
  expect(reads.sort()).toEqual(["0:getGenesisHash", "1:getGenesisHash"]);
  expect(prompts).toBe(0);
  expect(await walletSignedCount(page)).toBe(0);
  app.assertClean();
});
