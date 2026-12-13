/** Verification and an explicitly held, local wallet reply. Only Node holds the one-use key. */
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import { multisigPda, PACKET_DATA_SIZE, parseTransaction, proposalPda, SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import { signTransactionBytes } from "../e2e/support/wallet.ts";
import { walletInit } from "../src/features/send/check/fakeWallet.ts";

export const squadron = multisigPda(snapshot.createKey);
export const approvePath = `/s/${squadron}/proposals/6/sign/approve`;
const proposal = proposalPda(squadron, 6n);
const compute = "ComputeBudget111111111111111111111111111111";
const endpoints = ["https://independent-a.test", "https://independent-b.test"];
const walletName = "Phone test wallet";

/** Decode independently before allowing the test key to sign, including on a retry. */
function checkApproval(wire: string, member: string) {
  const bytes = Buffer.from(wire, "base64");
  assert.equal(bytes.toString("base64"), wire);
  assert.ok(bytes.length <= PACKET_DATA_SIZE);
  const { signatures, message, messageBytes } = parseTransaction(bytes);
  assert.equal(signatures.length, 1);
  assert.ok(signatures[0]!.every(b => b === 0));
  assert.equal(message.version, 0);
  assert.deepEqual(message.lookups, []);
  assert.deepEqual(message.header, { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 3 });
  const keys = message.staticKeys;
  assert.equal(keys[0], member);
  assert.equal(keys[1], proposal);
  assert.deepEqual(keys.slice(2).sort(), [compute, SQUADS_PROGRAM_ID, squadron].sort());
  assert.deepEqual(message.instructions.map(ix => keys[ix.programIdIndex]), [compute, compute, SQUADS_PROGRAM_ID]);
  const [limit, price, vote] = message.instructions;
  assert.deepEqual(limit!.accountIndexes, []);
  assert.deepEqual(price!.accountIndexes, []);
  const units = Buffer.from(limit!.data);
  assert.equal(units.length, 5);
  assert.equal(units[0], 2);
  assert.equal(units.readUInt32LE(1), 57_840); // Fixture simulation of 48,200 units with the builder's 20% margin.
  assert.deepEqual([...price!.data], [3, 0, 0, 0, 0, 0, 0, 0, 0]);
  const discriminator = createHash("sha256").update("global:proposal_approve").digest().subarray(0, 8);
  assert.deepEqual([...vote!.data], [...discriminator, 0]); // No memo or trailing payload.
  assert.deepEqual(vote!.accountIndexes.map(index => keys[index]), [squadron, member, proposal]);
  return messageBytes;
}

export async function bootPhone(page: Page, baseURL: string, mismatch = false) {
  const signer = Keypair.generate();
  const member = signer.publicKey.toBase58();
  const errors: string[] = [];
  const genesis: string[] = [];
  const received: string[] = [];
  const signed: string[] = [];
  let prompt: PromiseWithResolvers<boolean> | null = null;
  page.on("pageerror", error => errors.push(error.message));
  await page.context().routeWebSocket("**/*", socket => { errors.push("Unexpected WebSocket"); return socket.close(); });
  await page.context().route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseURL && request.method() === "GET") return route.continue();
    if (endpoints.includes(url.origin) && url.pathname === "/" && request.method() === "POST") {
      const body = request.postDataJSON();
      if (body.method === "getGenesisHash") {
        genesis.push(url.origin);
        return route.fulfill({ json: { jsonrpc: "2.0", id: body.id, result: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" } });
      }
    }
    errors.push(`Blocked ${request.method()} ${url.origin}`);
    return route.abort();
  });
  await page.addInitScript(({ signer, mismatch, name, endpoints }) => {
    const scope = globalThis as { __opensquadronLocalChain?: unknown };
    scope.__opensquadronLocalChain = { signer, market: "pass", mismatch };
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary: endpoints[0], rpcSecondary: endpoints[1],
    }));
    localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(name));
  }, { signer: member, mismatch, name: walletName, endpoints });
  await page.exposeBinding("__osqTransferTestSigner", async (source, wire: string, wrong: boolean, changed: boolean) => {
    assert.equal(source.page, page);
    assert.equal(source.frame, page.mainFrame());
    assert.equal(page.url(), baseURL + approvePath);
    assert.ok(!prompt && !wrong && !changed);
    received.push(wire);
    const ask = prompt = Promise.withResolvers<boolean>();
    try {
      if (!await ask.promise) throw new Error("User rejected the request.");
      assert.equal(page.url(), baseURL + approvePath);
      const original = checkApproval(wire, member);
      const response = signTransactionBytes(wire, signer);
      const transaction = parseTransaction(Buffer.from(response.signedB64, "base64"));
      assert.deepEqual(transaction.messageBytes, original);
      const key = await crypto.subtle.importKey("raw", new Uint8Array(signer.publicKey.toBytes()), "Ed25519", false, ["verify"]);
      assert.ok(await crypto.subtle.verify("Ed25519", key, new Uint8Array(transaction.signatures[0]!), new Uint8Array(original)));
      signed.push(response.signature);
      return response.signedB64;
    } finally {
      prompt = null;
    }
  });
  await page.addInitScript(walletInit, { name: walletName, address: member, testSigner: true });
  return {
    member, received, signed,
    async calls() {
      return page.evaluate(() => (window as unknown as { __sendWallet: { calls: number } }).__sendWallet.calls);
    },
    async inspect(count: number) {
      await expect.poll(() => received.length).toBe(count);
      expect(await this.calls()).toBe(count);
      checkApproval(received[count - 1]!, member);
      for (const endpoint of endpoints) expect(genesis.filter(host => host === endpoint).length).toBeGreaterThanOrEqual(count);
      expect(errors).toEqual([]);
    },
    answer(approve: boolean) {
      assert.ok(prompt);
      prompt.resolve(approve);
    },
    async finish(count: number) {
      expect(await this.calls()).toBe(count);
      expect(received).toHaveLength(count);
      expect(signed).toHaveLength(count ? 1 : 0);
      expect(prompt).toBeNull();
      expect(errors).toEqual([]);
    },
  };
}

export type PhoneWallet = Awaited<ReturnType<typeof bootPhone>>;
