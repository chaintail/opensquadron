/**
 * Development chain: a bank seeded from the squadron and balances the fixture hooks serve, with the
 * connected key added as a member that may propose. The fixture squadron's address is not a real
 * derivation of its create key, so the bank derives its own multisig from that key and the screen
 * signs against it (`ChainState.multisig`).
 */
import type { SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { createBank } from "./bank.ts";
import type { BankMember } from "./bank.ts";
import type { ChainState } from "../chain.ts";

const banks = new Map<string, ReturnType<typeof createBank>>();

/** The bank of the page, for checks that read what was sent. */
export function devBanks(): ReadonlyMap<string, ReturnType<typeof createBank>> {
  return banks;
}

export function createDevChain(a: { snapshot: SquadronSnapshot; balances: ValuedBalance[]; key: string }): ChainState {
  const id = `${a.snapshot.multisig}:${a.key}`;
  let bank = banks.get(id);
  if (!bank) {
    const members: BankMember[] = a.snapshot.members
      .filter((m) => m.key !== a.key)
      .map((m) => ({ key: m.key, mask: (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0) }));
    members.push({ key: a.key, mask: 7 });
    const vault = a.balances.filter((b) => b.holder === "vault" && b.vaultIndex === 0);
    bank = createBank({
      createKey: a.snapshot.createKey,
      threshold: Math.min(a.snapshot.threshold, members.filter((m) => m.mask & 2).length),
      timeLock: a.snapshot.timeLockSec,
      members,
      rentCollector: null,
      vaultLamports: BigInt(vault.find((b) => b.asset.mint === "SOL")?.amount ?? "0"),
      tokens: vault.filter((b) => b.asset.mint !== "SOL").map((b) => ({ mint: b.asset.mint, decimals: b.asset.decimals, raw: BigInt(b.amount) })),
    });
    banks.set(id, bank);
    if (typeof window !== "undefined") (window as unknown as { __opensquadronBanks?: unknown }).__opensquadronBanks = banks;
  }
  return { status: "ready", rpc: bank.rpc, multisig: bank.multisig };
}
