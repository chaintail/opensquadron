/**
 * Development chain: the in-memory bank of the send screen, seeded from the squadron the fixture
 * hooks serve, plus real SpendingLimit
 * accounts for the limits that squadron holds. Both "endpoints" read this one state. The fixture
 * squadron's address is not a derivation of its create key, so the bank derives its own multisig
 * and the screen signs against that one. Release builds never import this module (see ../device.ts).
 */
import { PublicKey } from "@solana/web3.js";
import { accounts } from "@sqds/multisig";
import type { AccountInfo, Address, ProgramAccountFilter, ReadOptions, Rpc, SquadronSnapshot, VerifiedRead } from "@opensquadron/contracts";
import { SQUADS_PROGRAM_ID, spendingLimitPda } from "@opensquadron/squads";
import { sha256Hex } from "@opensquadron/txcheck";
import { VERIFIED_TOKENS } from "../../../data/live/tokens.ts";
import { createBank } from "../../send/dev/bank.ts";
import type { BankMember } from "../../send/dev/bank.ts";
import type { Device, DeviceRpc } from "../engine.ts";

const SLOT = 4_000;
const PERIODS = { oneTime: 0, day: 1, week: 2, month: 3 } as const;
const ENDPOINTS: [string, string] = ["https://one.invalid", "https://two.invalid"];

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function hexBytes(h: string): Uint8Array {
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

/** What a check can read of the page's chain. */
export interface DevChain {
  device: Device;
  /** Transactions handed to `send`, base64, in order. */
  sent: string[];
  /** The spending limit accounts the chain holds, by address. */
  limits: ReadonlyMap<Address, AccountInfo>;
}

const chains = new Map<string, DevChain>();

export function devChains(): ReadonlyMap<string, DevChain> {
  return chains;
}

export function createDevChain(a: { snapshot: SquadronSnapshot; key: Address }): Device {
  const id = `${a.snapshot.multisig}:${a.key}`;
  const known = chains.get(id);
  if (known) return known.device;

  // The squadron as the hooks serve it, permissions as stored; a key that is not a member stays outside.
  const members: BankMember[] = a.snapshot.members.map((m) => ({ key: m.key, mask: (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0) }));
  const bank = createBank({
    createKey: a.snapshot.createKey,
    threshold: Math.min(a.snapshot.threshold, members.filter((m) => m.mask & 2).length),
    timeLock: a.snapshot.timeLockSec,
    members,
    rentCollector: a.snapshot.rentCollector,
    vaultLamports: 0n,
    tokens: [...VERIFIED_TOKENS.values()].filter((t) => t.mint !== "SOL").map((t) => ({ mint: t.mint, decimals: t.decimals, raw: 0n })),
  }, { confirmDelayMs: 200 });

  const limits = new Map<Address, AccountInfo>();
  a.snapshot.spendingLimits.forEach((l, n) => {
    const createKey = new PublicKey(hexBytes(sha256Hex(new TextEncoder().encode(`limit:${a.snapshot.multisig}:${n}`))));
    const address = spendingLimitPda(bank.multisig, createKey.toBase58());
    const account = accounts.SpendingLimit.fromArgs({
      multisig: new PublicKey(bank.multisig),
      createKey,
      vaultIndex: l.vaultIndex,
      mint: l.mint === "SOL" ? PublicKey.default : new PublicKey(l.mint),
      amount: BigInt(l.amount) as never,
      period: PERIODS[l.period],
      remainingAmount: BigInt(l.remaining) as never,
      lastReset: 0 as never,
      bump: 255,
      members: l.members.map((k) => new PublicKey(k)),
      destinations: l.destinations.map((k) => new PublicKey(k)),
    });
    limits.set(address, { address, owner: SQUADS_PROGRAM_ID, lamports: "2000000", executable: false, dataB64: b64(Uint8Array.from(account.serialize()[0])), slot: SLOT });
  });

  const receipt = (info: AccountInfo | null, address: Address) => {
    const data = info ? Uint8Array.from(atob(info.dataB64), (c) => c.charCodeAt(0)) : new Uint8Array();
    const tagged = new Uint8Array(data.length + 1);
    tagged[0] = info ? 1 : 0;
    tagged.set(data, 1);
    return { address, slot: SLOT, dataHash: sha256Hex(tagged) };
  };

  const base = bank.rpc;
  const payer: AccountInfo = { address: a.key, owner: PublicKey.default.toBase58(), lamports: "2000000000", executable: false, dataB64: "", slot: SLOT };
  const get = async (address: Address) => limits.get(address) ?? (address === payer.address ? payer : base.getAccount(address));
  const withLimits: DeviceRpc = {
    ...base,
    endpoint: ENDPOINTS[0],
    getAccount: get,
    getAccounts: async (list) => Promise.all(list.map(get)),
    // The offline bank simulates config compute only. Model the payer debit as a fixed fixture so
    // the same signed-wire cost and drift gates run in development, without any live RPC calls.
    simulate: async (wire, options) => {
      const result = await base.simulate(wire, options);
      if (result.accounts && options.accounts) {
        result.accounts = result.accounts.map((info, i) => options.accounts?.[i] === payer.address
          ? { ...payer, lamports: (BigInt(payer.lamports) - 2_005_000n).toString() } : info);
      }
      return result;
    },
    readVerified: async (list: Address[], _o?: ReadOptions) => {
      const accountsRead = await Promise.all(list.map(get));
      const read: VerifiedRead = { match: true, endpoints: [...ENDPOINTS], accounts: accountsRead.map((info, i) => receipt(info, list[i] as Address)) };
      return { accounts: accountsRead, read };
    },
    getProgramAccounts: async (_program: Address, filters: ProgramAccountFilter[]) => {
      // Only the spending limits of this multisig are served; the filter must ask for them.
      const wantsMultisig = filters.some((f) => "memcmp" in f && f.memcmp.bytesB58 === bank.multisig);
      return wantsMultisig ? [...limits.values()] : [];
    },
  };
  const reader = (endpoint: string): Rpc => ({ ...withLimits, endpoint });
  const device: Device = { rpc: withLimits, readers: [reader(ENDPOINTS[0]), reader(ENDPOINTS[1])], multisig: bank.multisig };
  const chain: DevChain = { device, sent: bank.sent, limits };
  chains.set(id, chain);
  if (typeof window !== "undefined") (window as unknown as { __opensquadronChange?: unknown }).__opensquadronChange = chains;
  return device;
}
