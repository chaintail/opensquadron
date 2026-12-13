import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { ComputeBudgetProgram, Keypair, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { multisigPda, vaultPda, SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { bootFixturePage } from "../../../../../e2e/support/page.ts";
import { signTransactionBytes } from "../../../../../e2e/support/wallet.ts";
import { walletInit, type WalletControl } from "../../../send/check/fakeWallet.ts";
import { RECIPIENT } from "../../../send/check/constants.ts";
import type { Bank } from "../../../send/dev/bank.ts";
import { transferBytes } from "../../../import/check/transfer.ts";
import { packet } from "../../../swap/e2e/siteFixture.ts";
import { deliver, emit, log, openProfile } from "./profile.ts";

export type Kind = "payment" | "swap";
export type Controls = {
  __sendWallet: WalletControl;
  __opensquadronBanks: Map<string, Bank>;
  swapFixture: { splitStatus: boolean; sent: number; wire: string };
};
const host = "https://app.opensquadron.com";
export const origin = "https://trade.example.test";
export const first = "53e7d844-fb85-4f97-8dbf-fe18610f40c4";
export const second = "04b4d056-58ac-4638-914d-b0cd2a6abc45";

/** The only signer is ephemeral, local to this test, and permitted one exact proposal packet. */
export async function prepare(page: Page, baseURL: string, kind: Kind, width: number) {
  const sample = kind === "swap" ? (await packet({ routed: true })).request : null;
  const multisig = sample?.multisig ?? multisigPda(snapshot.createKey);
  const vault = sample?.vaultIndex ?? 1;
  const address = vaultPda(multisig, vault);
  const root = "/s/" + multisig;
  const path = root + "/apps";
  const submitted = root + "/proposals/1";
  const pending = root + (sample ? "/swap" : "/import?vault=" + vault);
  const bytes = sample?.transaction ?? Buffer.from(transferBytes({ vault: address, to: RECIPIENT, lamports: 1234n, version: "v0" })).toString("base64");
  const signer = Keypair.generate();
  const key = signer.publicKey.toBase58();
  const signed: string[] = [];
  let signature = "";
  await page.setViewportSize({ width, height: 860 });
  await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" });
  const app = await bootFixturePage(page, { identity: "none" });
  await page.exposeBinding("__osqTransferTestSigner", async (source, raw: string) => {
    if (source.page !== page || source.frame !== page.mainFrame() || page.url() !== host + path || signed.length)
      throw new Error("Unexpected wallet request");
    const tx = VersionedTransaction.deserialize(Buffer.from(raw, "base64"));
    const ixs = TransactionMessage.decompile(tx.message).instructions.filter(ix => !ix.programId.equals(ComputeBudgetProgram.programId));
    expect(ixs.every(ix => ix.programId.toBase58() === SQUADS_PROGRAM_ID)).toBe(true);
    expect(ixs.map(ix => squadsInstructionName(ix.data))).toEqual(["vault_transaction_create", "proposal_create"]);
    const answer = signTransactionBytes(raw, signer);
    const result = VersionedTransaction.deserialize(Buffer.from(answer.signedB64, "base64"));
    expect(result.message.serialize()).toEqual(tx.message.serialize());
    const publicKey = await crypto.subtle.importKey("raw", new Uint8Array(signer.publicKey.toBytes()), "Ed25519", false, ["verify"]);
    expect(await crypto.subtle.verify("Ed25519", publicKey, new Uint8Array(result.signatures[0]!), new Uint8Array(tx.message.serialize()))).toBe(true);
    signature = answer.signature;
    signed.push(answer.signedB64);
    return answer.signedB64;
  });
  await page.addInitScript(walletInit, { address: key, testSigner: true });
  await page.addInitScript(() => localStorage.setItem("opensquadron.wallet.v1", JSON.stringify("Solflare")));
  await openProfile(page, baseURL, path, key, !!sample, sample ? undefined : address);
  if (vault) await page.getByTestId("apps-vault-select").selectOption(String(vault));
  await expect(page.getByTestId("apps-key")).toHaveText(address);

  async function request(id = first, site = origin) {
    await page.getByTestId("apps-url").fill(site);
    await page.getByTestId("apps-check-site").click();
    await page.getByTestId("apps-connect").click();
    await expect(page.getByTestId("apps-session")).toHaveAttribute("data-stage", "permission");
    await emit(page, { kind: "state", stage: "connected" });
    await expect(page.getByTestId("apps-session")).toHaveAttribute("data-stage", "connected");
    await deliver(page, bytes, id);
    await expect(page.getByTestId(sample ? "site-swap" : "s14-app")).toContainText(site);
  }

  async function review(status: "submitted" | "pending" = "submitted") {
    if (sample) {
      await page.evaluate(split => { (window as unknown as Controls).swapFixture.splitStatus = split; }, status === "pending");
      await page.getByRole("button", { name: "Check route" }).click();
      await expect(page.getByTestId("swap-minimum")).toHaveText("0.034567264 SOL");
      await page.getByRole("button", { name: "Review proposal" }).click();
    } else {
      await expect(page.getByTestId("s14-create")).toBeEnabled();
      await page.getByTestId("s14-create").click();
      if (status === "pending") await page.evaluate(address => {
        const bank = [...(window as unknown as Controls).__opensquadronBanks.values()].find(b => b.vault === address)!;
        const original = bank.rpc.confirm;
        bank.rpc.confirm = async () => { bank.rpc.confirm = original; throw new Error("No confirmation yet"); };
      }, address);
    }
    const hold = page.getByTestId(sample ? "swap-hold" : "s14-hold");
    await expect(hold).toBeEnabled();
    await hold.focus();
    return hold;
  }

  /** Record the attempted packet without applying the failed transaction to the bank. */
  async function failPayment() {
    expect(sample).toBeNull();
    await page.exposeFunction("__failedPayment", (wire: string) => {
      expect(wire).toEqual(signed[0]);
      return signature;
    });
    await page.evaluate(address => {
      const w = window as unknown as Controls & { __failedPayment(wire: string): Promise<string> };
      const bank = [...w.__opensquadronBanks.values()].find(b => b.vault === address)!;
      bank.rpc.send = wire => {
        bank.sent.push(wire);
        return w.__failedPayment(wire);
      };
      bank.rpc.confirm = async signature => ({ signature, slot: 4000, confirmationStatus: "confirmed", err: '"AccountNotFound"' });
    }, address);
  }

  async function confirm(status: "submitted" | "pending") {
    await review(status);
    await page.keyboard.down("Space");
    try { await page.waitForURL(host + (status === "submitted" ? submitted : pending), { timeout: 15_000 }); }
    finally { await page.keyboard.up("Space"); }
  }

  async function assertCalls(calls: number, messages: Record<string, unknown>[], walletCalls = calls, opens = 1) {
    const seen = await page.evaluate(swap => {
      const w = window as unknown as Controls;
      const wires = swap ? (w.swapFixture.sent ? [w.swapFixture.wire] : [])
        : [...(w.__opensquadronBanks?.values() ?? [])].flatMap(bank => bank.sent);
      return { calls: w.__sendWallet.calls, sends: swap ? w.swapFixture.sent : wires.length, wires };
    }, !!sample);
    expect(seen.calls).toBe(walletCalls);
    expect(signed).toHaveLength(calls);
    expect(seen.sends).toBe(calls);
    expect(seen.wires.every((wire, index) => wire === signed[index])).toBe(true);
    const events = await log(page);
    expect(events.filter(e => e.kind === "open")).toHaveLength(opens);
    expect(events.filter(e => e.kind === "result")).toEqual(messages);
    expect(page.context().pages()).toHaveLength(1);
    app.assertClean();
  }

  async function back() {
    await page.goBack();
    await expect(page).toHaveURL(host + path);
    await expect(page.getByTestId("apps-vault")).toBeVisible();
    await expect(page.getByTestId("apps-session")).toHaveCount(0);
    await expect(page.getByTestId("apps-request-help")).toHaveCount(0);
  }
  // The popup's generic Swap redirect and the vault-specific recovery link share a receipt key.
  return { address, multisig, path, submitted, pending: sample ? pending + "?vault=" + vault : pending,
    request, review, failPayment, confirm, assertCalls, back, vault, key };
}
