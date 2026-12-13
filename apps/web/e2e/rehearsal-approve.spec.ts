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
import { PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { SQUADS_PROGRAM_ID, proposalPda } from "@opensquadron/squads";
import { SolanaRpc } from "@opensquadron/solana";
import { createLiveEngine } from "../src/features/sign/live.ts";
import { attachEd25519Wallet } from "./support/wallet.ts";
import { holdToConfirm } from "./support/page.ts";
import {
  assertVoterOnSquadron,
  loadRehearsalRig,
  parseVoterKey,
  validateAddress,
  writeRehearsalReceipt,
} from "./rehearsal/rig.ts";
import type { RehearsalReceipt } from "./rehearsal/rig.ts";
import { startRehearsalChain } from "./rehearsal/litesvm-rpc.ts";
import { findApprovableProposal } from "./rehearsal/flow.ts";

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
  test("records one verified approve signature on the local testkit chain copy", async ({ page }, info) => {
    test.skip(MODE !== "testkit", "Testkit rehearsal check runs when OSQ_REHEARSAL_MODE is not mainnet");

    const chain = await startRehearsalChain();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    try {
      const allowedOrigins = new Set([new URL(chain.endpoints[0]).origin, new URL(chain.endpoints[1]).origin]);
      await page.context().route("**/*", (route) => {
        const url = new URL(route.request().url());
        const isLocalApp = url.hostname === "127.0.0.1" || url.hostname === "localhost";
        if (isLocalApp || allowedOrigins.has(url.origin)) return route.continue();
        return route.abort();
      });

      const wallet = await attachEd25519Wallet(page, chain.voter1, { name: "Rehearsal Voter" });
      await seedEndpointSettings(page, chain.endpoints);

      await page.goto(`/s/${chain.multisig}/proposals/${chain.proposalIndex}/sign/approve`);
      await expect(page.getByTestId("s11")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 30_000 });
      await holdToConfirm(page);

      // The first vote in a two-member quorum must not suggest the whole proposal passed.
      await expect(page.getByTestId("s11-result")).toContainText("Voted to approve", { timeout: 30_000 });
      await expect(page.getByTestId("s11-result")).toContainText(/1\s+of\s+2/);
      await expect(page.getByTestId("s11-signature")).toBeVisible();
      expect(wallet.signedSignatures).toHaveLength(1);
      const signature = wallet.signedSignatures[0]!;
      expect(signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
      expect(chain.requestCounts.primary).toBeGreaterThan(0);
      expect(chain.requestCounts.secondary).toBeGreaterThan(0);

      // Verify on-chain Squads v4 Proposal account in LiteSVM records voter1's approval.
      const propKey = new PublicKey(proposalPda(chain.multisig, chain.proposalIndex));
      const propAccount = chain.svm.getAccount(propKey);
      expect(propAccount).not.toBeNull();
      const [decoded] = multisig.accounts.Proposal.fromAccountInfo({
        owner: propAccount!.owner,
        lamports: Number(propAccount!.lamports),
        data: propAccount!.data,
        executable: false,
        rentEpoch: 0,
      });
      const approvedAfter = decoded.approved.map((k) => k.toBase58());
      expect(approvedAfter).toEqual([chain.voter1.publicKey.toBase58()]);
      expect(decoded.status.__kind).toBe("Active");

      const receipt: RehearsalReceipt = {
        format: "opensquadron-rehearsal-approve-v1",
        mode: "testkit",
        status: "PASS",
        multisig: chain.multisig,
        proposalIndex: chain.proposalIndex,
        action: "approve",
        programId: SQUADS_PROGRAM_ID,
        signer: wallet.address,
        signature,
        slot: Number(chain.svm.getClock().slot),
        endpoints: chain.endpoints,
        approvedAfter,
        proposalStatusAfter: decoded.status.__kind.toLowerCase(),
        observedAt: new Date().toISOString(),
      };
      const receiptPath = process.env.OSQ_REHEARSAL_RECEIPT ?? info.outputPath("rehearsal-approve-testkit.json");
      writeRehearsalReceipt(receiptPath, receipt);
      expect(errors).toEqual([]);
    } finally {
      await chain.close();
    }
  });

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

  test("scheduled mainnet rehearsal approve records one confirmed signature", async ({ page }, info) => {
    test.skip(MODE !== "mainnet", "Mainnet rehearsal runs only when OSQ_REHEARSAL_MODE=mainnet in scheduled CI");

    const rig = loadRehearsalRig();
    const multisigAddress = process.env.OSQ_REHEARSAL_MULTISIG
      ? validateAddress(process.env.OSQ_REHEARSAL_MULTISIG, "multisig")
      : rig.multisig;
    const endpoints: readonly [string, string] = [
      process.env.OSQ_RPC_PRIMARY || rig.endpoints[0],
      process.env.OSQ_RPC_SECONDARY || rig.endpoints[1],
    ];
    const signer = parseVoterKey(process.env.OSQ_REHEARSAL_VOTER_KEY);
    const voter = assertVoterOnSquadron(signer, rig.voters);

    const proposalIndex =
      process.env.OSQ_REHEARSAL_PROPOSAL_INDEX?.trim() ||
      (await findApprovableProposal(endpoints, multisigAddress, voter));
    if (!proposalIndex) {
      throw new Error(`No open proposal awaiting approval from ${voter} on rehearsal squadron ${multisigAddress}`);
    }

    const wallet = await attachEd25519Wallet(page, signer, { name: "Rehearsal Voter" });
    await seedEndpointSettings(page, endpoints);

    await page.goto(`/s/${multisigAddress}/proposals/${proposalIndex}/sign/approve`);
    await expect(page.getByTestId("s11")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 30_000 });
    await holdToConfirm(page);

    // An existing vote may or may not make this the final approval. Check the account below.
    await expect(page.getByTestId("s11-result")).toContainText(/Voted to approve|Approved/, { timeout: 60_000 });
    expect(wallet.signedSignatures).toHaveLength(1);
    const signature = wallet.signedSignatures[0]!;
    expect(signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);

    const rpc = new SolanaRpc([endpoints[0], endpoints[1]]);
    const status = await rpc.confirm(signature, { commitment: "confirmed", timeoutMs: 60_000 });
    expect(status.err).toBeNull();
    const after = await createLiveEngine(endpoints).read(multisigAddress, proposalIndex);
    expect(after.kind).toBe("read");
    if (after.kind !== "read") throw new Error("Endpoints disagreed after mainnet rehearsal approve");
    expect(after.approved).toContain(voter);

    const receipt: RehearsalReceipt = {
      format: "opensquadron-rehearsal-approve-v1",
      mode: "mainnet",
      status: "PASS",
      multisig: multisigAddress,
      proposalIndex,
      action: "approve",
      programId: SQUADS_PROGRAM_ID,
      signer: voter,
      signature,
      slot: status.slot,
      endpoints,
      approvedAfter: after.approved,
      proposalStatusAfter: after.status,
      observedAt: new Date().toISOString(),
    };
    const receiptPath = process.env.OSQ_REHEARSAL_RECEIPT ?? info.outputPath("rehearsal-approve-mainnet.json");
    writeRehearsalReceipt(receiptPath, receipt);
  });
});
