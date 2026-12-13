import type { AccountInfo, Rpc, RpcHelpers } from "@opensquadron/contracts";
import { verifiedReadPreimage } from "@opensquadron/contracts";
import { signingLookupTable } from "@opensquadron/solana";
import { sha256Hex } from "@opensquadron/txcheck";
import { createBank } from "../../send/dev/bank.ts";
import { TREASURER as creator } from "../../send/check/constants.ts";
import { mint } from "./payments.ts";
import { expandSimulation } from "./lookupBank.ts";
import vector from "./site-payments-lookups.json" with { type: "json" };

export const lookupInput = { multisig: vector.multisig, vaultIndex: vector.vaultIndex, creator, reviewedVault: vector.vault };

export function lookupFixture() {
  const bank = createBank({
    createKey: vector.createKey, threshold: 1, timeLock: 60, members: [{ key: creator, mask: 7 }], rentCollector: null,
    vaultIndex: vector.vaultIndex, vaultLamports: 7_000_000_000n, tokens: [{ mint, decimals: 6, raw: 13_000_000n }],
  });
  const info = new Map<string, AccountInfo>(vector.tables.map(row => [row.address, { ...row }]));
  const calls = { tables: [] as number[], clocks: [] as number[], simulated: 0 };
  const pair: [string, string] = ["https://send-a.test", "https://send-b.test"];
  const rpc: Rpc & Pick<RpcHelpers, "readClock"> = {
    ...bank.rpc,
    async readClock(options) {
      calls.clocks.push(options?.minContextSlot ?? 0);
      return { clock: { slot: 4000, epoch: 1, unixTimestamp: Math.floor(Date.now() / 1000) },
        read: { match: true, endpoints: pair, slots: [4000, 4000] } };
    },
    async readVerified(ids, options) {
      const result = await bank.rpc.readVerified(ids, options);
      if (ids.some(id => vector.tables.some(t => t.address === id))) calls.tables.push(options?.minContextSlot ?? 0);
      for (const [i, address] of ids.entries()) {
        const table = info.get(address);
        if (!table) continue;
        result.accounts[i] = { ...table };
        result.read.accounts[i] = { address, slot: table.slot,
          dataHash: sha256Hex(verifiedReadPreimage(Buffer.from(table.dataB64, "base64"))) };
      }
      return result;
    },
    async simulate(wire, options) {
      calls.simulated++;
      const tables = [...info.values()].map(t => signingLookupTable(t, t.address));
      return bank.rpc.simulate(expandSimulation(wire, tables), options);
    },
  };
  return { rpc, info, calls, bank };
}
