/** Test-only observer and accounting checks. No private keys or wire payloads leave this process. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type BrowserContext } from "@playwright/test";
import { ed25519 } from "@noble/curves/ed25519.js";
import BN from "bn.js";
import { SQUADS } from "@opensquadron/testkit";
import type { AccountInfo } from "@opensquadron/contracts";
import { DOVES_PROGRAM_ID, JUPITER_POOL, JUPITER_POOL_CUSTODY_PINS, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";
import { Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { encodeBase58 } from "../support/wallet.ts";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

export const funding = 2_000_000_000n;
const network = 10_000n; // Two signatures in this fixture.
export const sol = (raw: bigint) => {
  const digits = raw.toString().padStart(10, "0");
  return `${digits.slice(0, -9)}.${digits.slice(-9)}`.replace(/\.?0+$/, "") + " SOL";
};

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const key = (kp: Keypair) => kp.publicKey.toBase58();

/** The Squads testkit has two custodies. Complete the pool read for the app's Jupiter
 * adapter without importing any recorded positions or touching an existing account.
 * No oracle value is used to value this empty vault. SOL spot prices stay offline. */
export function supplyMarketAccounts(chain: RehearsalChainFixture) {
  const recording = new URL("../../../../packages/venue-jupiter/src/read/fixtures/mainnet.json", import.meta.url);
  const { accounts } = JSON.parse(readFileSync(recording, "utf8")) as { accounts: Record<string, AccountInfo> };
  const market = new Set([JUPITER_POOL, ...JUPITER_POOL_CUSTODY_PINS]);
  for (const row of Object.values(accounts)) {
    if (row.owner !== DOVES_PROGRAM_ID && !(row.owner === JUPITER_PROGRAM_ID && market.has(row.address))) continue;
    const address = new PublicKey(row.address);
    if (chain.svm.getAccount(address)) continue;
    expect(row.executable).toBe(false);
    chain.svm.setAccount(address, {
      lamports: BigInt(row.lamports), data: Buffer.from(row.dataB64, "base64"),
      owner: new PublicKey(row.owner), executable: false,
    });
  }
}

export function prepare(chain: RehearsalChainFixture, charge: bigint, proposer?: Keypair) {
  const { svm } = chain;
  expect(svm.inner.getSigverify()).toBe(true);
  expect(svm.getAccount(SQUADS.program)?.executable).toBe(true);
  const config = svm.getAccount(SQUADS.programConfig)!;
  const data = Buffer.from(config.data);
  const [stock] = sqds.accounts.ProgramConfig.deserialize(data);
  expect(stock.multisigCreationFee.toString()).toBe("0");
  if (charge !== 0n) {
    // This disposable ledger only. Preserve authority, treasury, program and account metadata.
    const [modified] = sqds.accounts.ProgramConfig.fromArgs({
      ...stock, multisigCreationFee: new BN(charge.toString()),
    }).serialize();
    svm.setAccount(SQUADS.programConfig, { ...config, data: modified });
  }
  const [settings] = sqds.accounts.ProgramConfig.deserialize(Buffer.from(svm.getAccount(SQUADS.programConfig)!.data));
  expect(settings.multisigCreationFee.toString()).toBe(charge.toString());
  expect(settings.treasury.equals(stock.treasury)).toBe(true);
  const { treasury } = settings;
  const before = svm.getAccount(treasury)!.lamports;
  const founder = Keypair.generate();
  const voter = Keypair.generate();
  const members = [key(founder), key(voter), key(Keypair.generate()), ...(proposer ? [key(proposer)] : [])] as const;
  const masks = [7, 2, 7, ...(proposer ? [1] : [])]; // Full, vote, full, optional propose.
  svm.airdrop(founder.publicKey, funding);
  const slot = Number(svm.getClock().slot);
  const receiptKey = `opensquadron.creation.v1.mainnet-beta.${members[0]}`;
  const label = "Field notes";
  function checkBalances(debit: bigint) {
    expect(svm.getAccount(treasury)!.lamports).toBe(before + (debit ? charge : 0n));
    expect(svm.getAccount(founder.publicKey)!.lamports).toBe(funding - debit);
    for (const member of members.slice(1)) expect(svm.getAccount(new PublicKey(member))).toBeNull();
  }
  checkBalances(0n);
  return { chain, founder, voter, members, masks, slot, charge, receiptKey, label, checkBalances };
}

export type Creation = ReturnType<typeof prepare>;

export async function isolate(context: BrowserContext, app: string, chain: RehearsalChainFixture) {
  const { origin, hostname } = new URL(app);
  expect(["localhost", "127.0.0.1"]).toContain(hostname);
  const rpc = new Set(chain.endpoints);
  expect([...rpc].map(url => new URL(url).hostname).sort()).toEqual(["127.0.0.1", "localhost"]);
  const journal = {
    hide: false, hidden: 0, errors: 0, sends: 0,
    genesis: new Set<string>(), writes: new Set<string>(), status: new Set<string>(),
    simulations: new Map<string, Set<string>>(), created: new Map<string, string>(),
    signature: "", multisig: "",
  };
  context.on("page", page => page.on("pageerror", () => { journal.errors++; }));
  for (const page of context.pages()) page.on("pageerror", () => { journal.errors++; });
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    if (!rpc.has(url.origin)) return route.abort();
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      for (const { method, params } of Array.isArray(body) ? body : [body]) {
        if (method === "getGenesisHash") journal.genesis.add(url.origin);
        if (method === "getSignatureStatuses" && journal.signature && params[0].includes(journal.signature)) {
          if (journal.hide) {
            journal.hidden++;
            return route.abort();
          }
          journal.status.add(url.origin);
        }
        if (method !== "sendTransaction" && method !== "simulateTransaction") continue;
        const bytes = Buffer.from(params[0], "base64");
        const tx = VersionedTransaction.deserialize(bytes);
        const message = tx.message.serialize();
        const payer = tx.message.staticAccountKeys[0]!;
        const createKey = tx.message.staticAccountKeys[1]!;
        const ms = sqds.getMultisigPda({ createKey })[0].toBase58();
        const hash = digest(message);
        expect(tx.signatures.length).toBe(2);
        expect(ed25519.verify(tx.signatures[1]!, message, createKey.toBytes())).toBe(true);
        if (method === "simulateTransaction") {
          expect(params[1].accounts.addresses).toEqual([payer.toBase58(), ms]);
          expect(tx.signatures[0]!.every(byte => byte === 0)).toBe(true);
          const seen = journal.simulations.get(hash) ?? new Set<string>();
          seen.add(url.origin);
          journal.simulations.set(hash, seen);
          journal.created.set(ms, createKey.toBase58());
        } else {
          expect(journal.simulations.get(hash)).toEqual(rpc);
          expect(journal.genesis).toEqual(rpc);
          expect(ed25519.verify(tx.signatures[0]!, message, payer.toBytes())).toBe(true);
          journal.signature = encodeBase58(tx.signatures[0]!);
          journal.multisig = ms;
          journal.sends++;
          journal.writes.add(digest(bytes));
        }
      }
    }
    return route.continue();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, appOrigin]) => {
    if (location.origin !== appOrigin) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", serverUrl: "", rpcPrimary, rpcSecondary, explorer: "solscan",
    }));
  }, [...chain.endpoints, origin]);
  return journal;
}

export type Journal = Awaited<ReturnType<typeof isolate>>;

export function assertLedger(c: Creation, j: Journal, quote: { multisig: string; vault: string; details: string[]; total: string }) {
  const { chain: { svm }, charge, members } = c;
  expect(j.writes.size).toBe(1);
  expect(j.multisig).toBe(quote.multisig);
  expect(svm.inner.getSigverify()).toBe(true);
  const multisigPda = new PublicKey(j.multisig);
  const row = svm.getAccount(multisigPda)!;
  expect(row.owner.equals(SQUADS.program)).toBe(true);
  expect(row.executable).toBe(false);
  const [account] = sqds.accounts.Multisig.deserialize(Buffer.from(row.data));
  expect(account.createKey.toBase58()).toBe(j.created.get(j.multisig));
  expect(account.configAuthority.equals(SystemProgram.programId)).toBe(true);
  expect(account.transactionIndex.toString()).toBe("0");
  expect(account.threshold).toBe(2);
  expect(account.timeLock).toBe(3600);
  expect(account.members.map(m => `${m.key.toBase58()}:${m.permissions.mask}`).sort()).toEqual(
    members.map((address, i) => `${address}:${c.masks[i]}`).sort(),
  );
  const vault = sqds.getVaultPda({ multisigPda, index: 0 })[0];
  expect(vault.toBase58()).toBe(quote.vault);
  expect(account.rentCollector?.equals(vault)).toBe(true);
  expect(svm.getAccount(vault)).toBeNull();
  const rent = svm.minimumBalanceForRentExemption(BigInt(row.data.length));
  expect(row.lamports).toBe(rent);
  const debit = charge + rent + network;
  c.checkBalances(debit);
  expect(quote.details).toEqual([sol(charge), sol(rent), sol(network), sol(funding), `${members.length} members`, "2 of 3", "1 h", "Vault 0"]);
  expect(quote.total).toBe(sol(debit));
}
