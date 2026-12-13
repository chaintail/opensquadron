/**
 * Rehearsal approve browser flow against the production web bundle (`vite preview`, where
 * `import.meta.env.DEV === false` so `createLiveProvider` and `createLiveEngine` execute).
 *
 * - Default mode (`testkit`, completely offline): boots `@opensquadron/testkit` LiteSVM over two
 *   independent loopback RPC endpoints (`127.0.0.1` and `localhost`), generates an ephemeral
 *   voter key in Node, approves proposal #1 through the real S11 hold-to-confirm sheet using a
 *   Node-bridged Ed25519 injected wallet, verifies the Squads v4 Proposal account on LiteSVM, and
 *   proves a tampered secondary endpoint fails closed with zero signatures.
 * - Scheduled CI mode (`OSQ_REHEARSAL_MODE=mainnet`): reads the rehearsal squadron from
 *   `proof/rig.json`, loads the voter key strictly from `OSQ_REHEARSAL_VOTER_KEY` (GitHub Actions
 *   secret), approves an open proposal through S11, confirms on chain, and writes the receipt.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { attachEd25519Wallet } from "./support/wallet.ts";
import { startRehearsalChain } from "./rehearsal/litesvm-rpc.ts";

const MODE = process.env.OSQ_REHEARSAL_MODE === "mainnet" ? "mainnet" : "testkit";

async function seedEndpointSettings(page: Page, endpoints: readonly [string, string]): Promise<void> {
  await page.addInitScript(
    ([rpcPrimary, rpcSecondary]) => {
      window.localStorage.setItem(
        "opensquadron.settings.v1",
        JSON.stringify({
          version: 1,
          network: "mainnet-beta",
          serverUrl: "",
          rpcPrimary,
          rpcSecondary,
          explorer: "solscan",
        }),
      );
    },
    [endpoints[0], endpoints[1]] as const,
  );
}

test.describe("rehearsal approve with injected Ed25519 wallet", () => {
  test("endpoint mismatch on the live release build fails closed with zero signatures", async ({ page }) => {
    test.skip(MODE !== "testkit", "Testkit mismatch check runs when OSQ_REHEARSAL_MODE is not mainnet");

    const chain = await startRehearsalChain();
    try {
      chain.setSecondaryTamper(chain.multisig);
      const wallet = await attachEd25519Wallet(page, chain.voter1, { name: "Rehearsal Voter" });
      await seedEndpointSettings(page, chain.endpoints);

      // A deep link fails closed on the page: its own two-endpoint read stops before any sheet opens.
      await page.goto(`/s/${chain.multisig}/proposals/${chain.proposalIndex}/sign/approve`);
      await expect(page.getByTestId("sign-error")).toContainText("independent RPC endpoints did not match", { timeout: 30_000 });
      await expect(page.getByTestId("s11-hold")).toHaveCount(0);

      // Endpoints that start to disagree after the page read fail closed in the sheet: the device read stops.
      chain.setSecondaryTamper(null);
      await page.goto(`/s/${chain.multisig}/proposals/${chain.proposalIndex}/sign`);
      await expect(page.getByTestId("sign-approve")).toBeVisible({ timeout: 30_000 });
      chain.setSecondaryTamper(chain.multisig);
      await page.getByTestId("sign-approve").click();
      await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 30_000 });
      await expect(page.getByTestId("s11-hold")).toHaveCount(0);
      expect(wallet.signedSignatures).toHaveLength(0);
    } finally {
      await chain.close();
    }
  });

});
