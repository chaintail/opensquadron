/** Disposable LiteSVM accounts with no proposal or spending limit pointing at the extra vault. */
import { createHash } from "node:crypto";
import { expect, type BrowserContext } from "@playwright/test";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { SQUADS, setupMultisig } from "@opensquadron/testkit";
import { supplyMarketAccounts } from "./creationLedger.ts";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

export const initial = 7_125_600_000n;
export const primaryBalance = 500_000_000n;
export const amount = 12_345_678n;

export function seed(chain: RehearsalChainFixture) {
  const { svm, voter1, voter2 } = chain;
  expect(svm.inner.getSigverify()).toBe(true);
  const { multisigPda, vaultPda: zero } = setupMultisig(svm, {
    member: voter1, threshold: 2, timeLock: 60,
    members: [voter1, voter2].map(member => ({ key: member.publicKey, permissions: sqds.types.Permissions.all() })),
  });
  const ms = multisigPda.toBase58();
  const vault = (index: number) => PublicKey.findProgramAddressSync(
    [Buffer.from("multisig"), multisigPda.toBuffer(), Buffer.from("vault"), Buffer.of(index)], SQUADS.program,
  )[0];
  const seven = vault(7);
  expect(zero.equals(vault(0))).toBe(true);
  expect(seven.equals(sqds.getVaultPda({ multisigPda, index: 7 })[0])).toBe(true);
  svm.airdrop(zero, primaryBalance);
  svm.airdrop(seven, initial);
  supplyMarketAccounts(chain);
  const balance = (pda: PublicKey) => svm.getAccount(pda)?.lamports ?? 0n;
  const funded = Array.from({ length: 256 }, (_, i) => i).filter(i => balance(vault(i)) > 0n);
  expect(funded).toEqual([0, 7]);
  const limitTag = Buffer.from(sqds.accounts.spendingLimitDiscriminator);
  const limits = svm.inner.getProgramAccounts(SQUADS.program.toBytes())
    .filter(a => Buffer.from(a.account().data()).subarray(0, limitTag.length).equals(limitTag));
  expect(limits.length).toBe(0);
  const record = () => sqds.accounts.Multisig.deserialize(Buffer.from(svm.getAccount(multisigPda)!.data))[0];
  expect(record().transactionIndex.toString()).toBe("0");
  expect(record().timeLock).toBe(60);
  expect(record().threshold).toBe(2);
  expect(balance(chain.recipient)).toBe(0n);
  const url = `/s/${ms}/assets?vault=7`;
  const primary = `/s/${ms}/assets?vault=0`;
  return { chain, ms, zero, seven, vault, multisigPda, url, primary, balance, record };
}

export type Sparse = ReturnType<typeof seed>;
export const clock = (s: Sparse) => Number(s.chain.svm.getClock().unixTimestamp) * 1000;

/** Independent wire evidence before the browser opens. No external URL, redirect or wallet credentials. */
export async function checkPair(s: Sparse) {
  const keys = [s.ms, s.zero.toBase58(), s.vault(1).toBase58(), s.seven.toBase58()];
  const replies = [];
  for (const endpoint of s.chain.endpoints) {
    const target = new URL(endpoint);
    expect(["127.0.0.1", "localhost"]).toContain(target.hostname);
    expect(target.protocol).toBe("http:");
    const response = await fetch(target, {
      method: "POST", redirect: "error", credentials: "omit", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "getMultipleAccounts", params: [keys, { encoding: "base64" }], id: 1 }),
    });
    expect(response.ok).toBe(true);
    const { result } = await response.json();
    const [account, zero, gap, seven] = result.value;
    expect(account.owner).toBe(SQUADS.program.toBase58());
    expect(Buffer.from(account.data[0], "base64").equals(s.chain.svm.getAccount(s.multisigPda)!.data)).toBe(true);
    expect(gap).toBeNull();
    for (const [row, amount] of [[zero, primaryBalance], [seven, initial]]) {
      expect(row.owner).toBe(SystemProgram.programId.toBase58());
      expect(BigInt(row.lamports)).toBe(amount);
    }
    replies.push(JSON.stringify(result));
  }
  expect(replies.length).toBe(2);
  expect(replies[0] === replies[1]).toBe(true);
}

export async function isolate(context: BrowserContext, app: string, s: Sparse) {
  const { origin, hostname } = new URL(app);
  expect(["127.0.0.1", "localhost"]).toContain(hostname);
  const pair = new Set(s.chain.endpoints);
  expect([...pair].map(url => new URL(url).hostname).sort()).toEqual(["127.0.0.1", "localhost"]);
  const journal = {
    payment: false, offline: false, errors: 0, rejected: 0, simulations: 0, writes: new Set<string>(),
    verifiedSeven: new Set<string>(), verifiedSquadron: new Set<string>(),
  };
  context.on("page", page => page.on("pageerror", () => { journal.errors++; }));
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    if (!pair.has(url.origin)) return route.abort();
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      for (const { method, params } of Array.isArray(body) ? body : [body]) {
        if (method === "sendTransaction" || method === "simulateTransaction") {
          if (method === "simulateTransaction") journal.simulations++;
          else journal.writes.add(createHash("sha256").update(params[0], "base64").digest("hex"));
          if (!journal.payment) return route.abort();
        }
        if (journal.offline && url.origin === s.chain.endpoints[1]) {
          journal.rejected++;
          return route.abort("internetdisconnected");
        }
        if (method === "getMultipleAccounts") {
          if (params[0].includes(s.seven.toBase58())) journal.verifiedSeven.add(url.origin);
          if (params[0].includes(s.ms)) journal.verifiedSquadron.add(url.origin);
        }
      }
    }
    return route.continue();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, web]) => {
    if (location.origin !== web || localStorage.getItem("opensquadron.settings.v1")) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "", explorer: "solscan",
    }));
  }, [...s.chain.endpoints, origin]);
  return journal;
}
