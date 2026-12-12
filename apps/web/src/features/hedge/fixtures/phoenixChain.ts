/**
 * Tests only: the fixture chain's multisig (./engine/fixture.ts) plus Phoenix's accounts for the
 * squadron's vault 0 from the package's chain fixtures. Nothing here is part of the app.
 */
import type { AccountInfo, Address, SquadronSnapshot } from "@opensquadron/contracts";
import { sha256Hex } from "@opensquadron/txcheck";
import { makeChainCtx } from "@opensquadron/venue-phoenix/testing";
import { createFixtureChain } from "../engine/fixture.ts";
import type { FixtureChain } from "../engine/fixture.ts";

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** The fixture chain's multisig plus Phoenix's accounts for the R1 vault. */
export function phoenixChain(snapshot: SquadronSnapshot, trader?: AccountInfo | null): FixtureChain {
  const chain = createFixtureChain(snapshot);
  const phoenix = makeChainCtx(trader === undefined ? { vault: snapshot.vaults[0]!.address } : { vault: snapshot.vaults[0]!.address, trader }).rpc;
  const read = async (list: readonly Address[]) => Promise.all(list.map((a) => (a === snapshot.multisig || snapshot.vaults.some(v => v.address === a) ? chain.getAccount(a) : phoenix.getAccount(a))));
  return {
    ...chain,
    getAccount: async (a) => (await read([a]))[0] ?? null,
    getAccounts: async (list) => read(list),
    readVerified: async (list) => {
      const accounts = await read(list);
      return {
        accounts,
        read: {
          match: true, endpoints: ["https://fixture-a.invalid", "https://fixture-b.invalid"],
          accounts: accounts.map((a, i) => {
            const data = a ? fromBase64(a.dataB64) : new Uint8Array();
            const tagged = new Uint8Array(data.length + 1);
            if (a) { tagged[0] = 1; tagged.set(data, 1); }
            return { address: list[i]!, slot: a?.slot ?? snapshot.slot, dataHash: sha256Hex(tagged) };
          }),
        },
      };
    },
  };
}

