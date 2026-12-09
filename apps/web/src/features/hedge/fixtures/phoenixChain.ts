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
  const read = async (list: readonly Address[]) => Promise.all(list.map((a) => (a === snapshot.multisig ? chain.getAccount(a) : phoenix.getAccount(a))));
  return {
    ...chain,
    getAccount: async (a) => (await read([a]))[0] ?? null,
    getAccounts: async (list) => read(list),
    readVerified: async (list) => {
      const accounts = await read(list);
      return {
        accounts,
        read: {
          match: true, endpoints: ["fixture://chain-a", "fixture://chain-b"],
          accounts: accounts.flatMap((a) => (a ? [{ address: a.address, slot: a.slot, dataHash: sha256Hex(fromBase64(a.dataB64)) }] : [])),
        },
      };
    },
  };
}

