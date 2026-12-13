/** Local test support. Supply a controllable table account and paired clock to the dev bank.
 * Only its unsigned inner simulation needs expanding for the bank's static-key interpreter. */
import type { Page } from "@playwright/test";
import { TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Rpc, RpcHelpers } from "@opensquadron/contracts";
import { signingLookupTable } from "@opensquadron/solana";
import type { Bank } from "../../send/dev/bank.ts";
import vector from "./site-payments-lookups.json" with { type: "json" };

const defaultTables = vector.tables.map(t => signingLookupTable(t, t.address));

export function expandSimulation(wire: string, tables = defaultTables) {
  const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
  if (tx.message.version === "legacy" || !tx.message.addressTableLookups.length) return wire;
  if (tx.signatures.some(s => s.some(Boolean))) throw new Error("Simulation fixture accepts unsigned messages only.");
  const plain = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables });
  return Buffer.from(new VersionedTransaction(plain.compileToV0Message()).serialize()).toString("base64");
}

type Row = AccountInfo & { dataHash: string };
type Mode = "ready" | "closed" | "disagree" | "stale" | "changed";
type TestGlobals = {
  __opensquadronBanks?: Map<string, Bank>;
  __lookupState: { mode: Mode; reads: number; clocks: number };
  __expandSimulation: (wire: string) => Promise<string>;
};

/** Installs before the site or import route loads. No app source reaches this helper. */
export async function installLookupBank(page: Page, mode: Mode = "ready") {
  await page.exposeFunction("__expandSimulation", expandSimulation);
  await page.addInitScript(({ tables, mode }: { tables: Row[]; mode: Mode }) => {
    const root = window as unknown as TestGlobals;
    const state = root.__lookupState = { mode, reads: 0, clocks: 0 };
    let banks = root.__opensquadronBanks;
    const installed = new WeakSet<Rpc>();
    const setup = () => {
      for (const bank of banks?.values() ?? []) {
        const rpc: Rpc & Partial<Pick<RpcHelpers, "readClock">> = bank.rpc;
        if (installed.has(rpc)) continue;
        installed.add(rpc);
        const verified = rpc.readVerified.bind(rpc);
        const simulate = rpc.simulate.bind(rpc);
        rpc.readClock = async () => {
          state.clocks++;
          return { clock: { slot: 4000, epoch: 1, unixTimestamp: Math.floor(Date.now() / 1000) },
            read: { match: true, endpoints: ["https://send-a.test", "https://send-b.test"], slots: [4000, 4000] } };
        };
        rpc.readVerified = async (ids, options) => {
          const result = await verified(ids, options);
          if (!ids.some(id => tables.some(t => t.address === id))) return result;
          state.reads++;
          if (state.mode === "disagree") result.read.match = false;
          for (const [i, id] of ids.entries()) {
            const row = tables.find(t => t.address === id);
            if (!row || state.mode === "closed") continue;
            const slot = state.mode === "stale" ? row.slot - 1 : row.slot;
            result.accounts[i] = { ...row, slot, lamports: state.mode === "changed" ? "4000001" : row.lamports };
            result.read.accounts[i] = { address: id, dataHash: row.dataHash, slot };
          }
          return result;
        };
        rpc.simulate = async (wire, options) => simulate(await root.__expandSimulation(wire), options);
      }
    };
    Object.defineProperty(root, "__opensquadronBanks", {
      configurable: true, get() { return banks; }, set(value) { banks = value; setup(); },
    });
    setup();
  }, { tables: vector.tables, mode });
}

export function changeLookup(page: Page, mode: Mode) {
  return page.evaluate(mode => { (window as unknown as TestGlobals).__lookupState.mode = mode; }, mode);
}

export function lookupCounts(page: Page) {
  return page.evaluate(() => (window as unknown as TestGlobals).__lookupState);
}
