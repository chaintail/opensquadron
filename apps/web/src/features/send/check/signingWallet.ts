/**
 * Synthetic member controlled by the Playwright process. Only the test's public address, unsigned
 * requests and signed responses cross into the isolated page. No keys are written to storage.
 */
import type { Page } from "@playwright/test";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { signTransactionBytes } from "../../../../e2e/support/wallet.ts";
import type { Bank } from "../dev/bank.ts";
import type { WalletControl } from "./fakeWallet.ts";
import { walletInit } from "./fakeWallet.ts";

interface Witness {
  address: string;
  request?: string;
  response?: string;
}

const wallets = new WeakMap<Page, Witness>();

export async function installTransferWallet(page: Page, refuse = false): Promise<string> {
  const installed = wallets.get(page);
  if (installed) return installed.address;
  const signer = Keypair.generate();
  const witness: Witness = { address: signer.publicKey.toBase58() };
  wallets.set(page, witness);
  await page.exposeFunction("__osqTransferTestSigner", async (request: string, otherKey: boolean, changed: boolean) => {
    const url = new URL(page.url());
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Signing is restricted to local fixtures.");
    const signed = signTransactionBytes(request, signer);
    witness.request = request;
    witness.response = signed.signedB64;
    if (!otherKey && !changed) return signed.signedB64;
    const tx = VersionedTransaction.deserialize(Buffer.from(request, "base64"));
    if (changed) {
      // A validly signed, decodable packet carrying a different blockhash than the review.
      tx.message.recentBlockhash = PublicKey.default.toBase58();
      return signTransactionBytes(Buffer.from(tx.serialize()).toString("base64"), signer).signedB64;
    }
    // Correct message, valid Ed25519 signature, wrong public key.
    const other = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
    if (!("privateKey" in other)) throw new Error("Test expected an Ed25519 key pair.");
    tx.signatures[0] = new Uint8Array(await crypto.subtle.sign("Ed25519", other.privateKey, Uint8Array.from(tx.message.serialize())));
    return Buffer.from(tx.serialize()).toString("base64");
  });
  await page.addInitScript(walletInit, { address: witness.address, testSigner: true, refuse });
  return witness.address;
}

/** Independent WebCrypto verification of the exact packet the fixture bank received. */
export async function verifiedPayer(page: Page, wire: string): Promise<string> {
  const witness = wallets.get(page);
  if (!witness?.request || wire !== witness.response) throw new Error("The bank did not receive the wallet response.");
  const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
  const payer = tx.message.staticAccountKeys[0]!;
  if (payer.toBase58() !== witness.address || tx.signatures.length !== 1) throw new Error("Unexpected fixture payer.");
  const publicKey = await crypto.subtle.importKey("raw", Uint8Array.from(payer.toBytes()), "Ed25519", false, ["verify"]);
  const valid = await crypto.subtle.verify("Ed25519", publicKey, Uint8Array.from(tx.signatures[0]!), Uint8Array.from(tx.message.serialize()));
  if (!valid) throw new Error("Invalid Ed25519 signature on the submitted transaction.");
  tx.signatures[0]!.fill(0);
  if (Buffer.from(tx.serialize()).toString("base64") !== witness.request) throw new Error("The submitted transaction changed.");
  return witness.address;
}

/** Change a paired read while the user has the wallet open. The Ed25519 response is still valid. */
export async function changeBeforeRelease(page: Page, issue: "vault balance" | "recipient account" | "endpoint pair", recipient: string) {
  await page.evaluate(({ issue, recipient }) => {
    const w = window as unknown as { __sendWallet: WalletControl; __opensquadronBanks: Map<string, Bank> };
    const bank = [...w.__opensquadronBanks.values()][0]!;
    const original = bank.rpc.readVerified;
    bank.rpc.readVerified = async (addresses, options) => {
      const result = await original(addresses, options);
      if (issue === "endpoint pair") result.read.match = false;
      const vault = result.accounts[addresses.indexOf(bank.vault)];
      if (vault && issue === "vault balance") vault.lamports = "5";
      if (vault && issue === "recipient account" && addresses.includes(recipient)) {
        result.accounts[addresses.indexOf(recipient)] = { ...vault, address: recipient, executable: true };
      }
      return result;
    };
    w.__sendWallet.release?.();
  }, { issue, recipient });
}
