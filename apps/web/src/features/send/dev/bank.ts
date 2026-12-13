/**
 * A small in-memory chain for development builds and the screen's checks. It stands in for the
 * device's two independent RPC endpoints: both "endpoints" read this one state, and a simulation
 * applies the system transfer, associated-token-account create and checked token transfer to a copy
 * of it. Release builds never import this module (see ../chain.ts).
 */
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Address, SignatureStatus, SimulationResult } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { multisigPda, proposalPda, sha256Hex, SQUADS_PROGRAM_ID, transactionPda, vaultPda } from "@opensquadron/txcheck";
import type { DeviceRpc } from "../engine.ts";

const SYSTEM = "11111111111111111111111111111111";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const ATA_RENT = 2_039_280n;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

interface Entry {
  owner: Address;
  lamports: bigint;
  data: Uint8Array;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function base58(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += (digits[i] as number) << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (const byte of bytes) {
    if (byte !== 0) break;
    out += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i] as number];
  return out;
}

const u64 = (view: DataView, at: number) => view.getBigUint64(at, true);

function key(address: Address): Uint8Array {
  return new PublicKey(address).toBytes();
}

export interface BankMember {
  key: Address;
  /** Squads permission mask: 1 initiate, 2 vote, 4 execute. */
  mask: number;
}

/** The Multisig account as the Squads program stores it. */
export function multisigAccountData(m: { createKey: Address; threshold: number; timeLock: number; transactionIndex: bigint; staleIndex: bigint; rentCollector: Address | null; members: BankMember[] }): Uint8Array {
  const out: number[] = [];
  const push = (b: ArrayLike<number>) => { for (let i = 0; i < b.length; i++) out.push(b[i] as number); };
  const n = (value: bigint, bytes: number) => { for (let i = 0; i < bytes; i++) out.push(Number((value >> BigInt(8 * i)) & 0xffn)); };
  push(Uint8Array.from(sha256Hex(new TextEncoder().encode("account:Multisig")).match(/../g)!.slice(0, 8).map((h) => parseInt(h, 16))));
  push(key(m.createKey));
  push(new Uint8Array(32));
  n(BigInt(m.threshold), 2);
  n(BigInt(m.timeLock), 4);
  n(m.transactionIndex, 8);
  n(m.staleIndex, 8);
  if (m.rentCollector) { out.push(1); push(key(m.rentCollector)); } else out.push(0);
  out.push(255);
  n(BigInt(m.members.length), 4);
  for (const member of m.members) { push(key(member.key)); out.push(member.mask); }
  return Uint8Array.from(out);
}

function mintData(decimals: number): Uint8Array {
  const d = new Uint8Array(82);
  d[44] = decimals;
  d[45] = 1;
  return d;
}

function tokenData(mint: Address, owner: Address, amount: bigint): Uint8Array {
  const d = new Uint8Array(165);
  d.set(key(mint), 0);
  d.set(key(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return d;
}

export interface BankSeed {
  createKey: Address;
  threshold: number;
  timeLock: number;
  members: BankMember[];
  rentCollector: Address | null;
  vaultLamports: bigint;
  vaultIndex?: number;
  /** SPL holdings of the selected vault. */
  tokens: { mint: Address; decimals: number; raw: bigint; owner?: Address }[];
}

export interface Bank {
  rpc: DeviceRpc;
  multisig: Address;
  vault: Address;
  /** Transactions handed to `send`, base64, in order. */
  sent: string[];
  /** Accounts as they stand now. */
  read(address: Address): Entry | undefined;
}

export function createBank(seed: BankSeed, options: { confirmDelayMs?: number } = {}): Bank {
  const slot = 4_000;
  const multisig = multisigPda(seed.createKey);
  const vault = vaultPda(multisig, seed.vaultIndex ?? 0);
  const state = new Map<Address, Entry>();
  let index = 0n;
  const storeMultisig = () => state.set(multisig, { owner: "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf", lamports: 3_000_000n, data: multisigAccountData({
    createKey: seed.createKey, threshold: seed.threshold, timeLock: seed.timeLock, transactionIndex: index, staleIndex: 0n, rentCollector: seed.rentCollector, members: seed.members }) });
  storeMultisig();
  state.set(vault, { owner: SYSTEM, lamports: seed.vaultLamports, data: new Uint8Array() });
  for (const t of seed.tokens) {
    state.set(t.mint, { owner: TOKEN_PROGRAM, lamports: 1_461_600n, data: mintData(t.decimals) });
    const owner = t.owner ?? vault;
    state.set(associatedTokenAddress(owner, t.mint), { owner: TOKEN_PROGRAM, lamports: ATA_RENT, data: tokenData(t.mint, owner, t.raw) });
  }
  const sent: string[] = [];

  const info = (address: Address, from: Map<Address, Entry>): AccountInfo | null => {
    const e = from.get(address);
    return e ? { address, owner: e.owner, lamports: e.lamports.toString(), executable: false, dataB64: b64(e.data), slot } : null;
  };

  function apply(from: Map<Address, Entry>, tx: VersionedTransaction): string | null {
    const message = TransactionMessage.decompile(tx.message);
    for (const ix of message.instructions) {
      const program = ix.programId.toBase58();
      const keys = ix.keys.map((k) => k.pubkey.toBase58());
      const data = Uint8Array.from(ix.data);
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (program === SYSTEM && data[0] === 2) {
        const amount = u64(view, 4);
        const src = from.get(keys[0] as string);
        if (!src || src.lamports < amount) return '{"InstructionError":[0,"InsufficientFunds"]}';
        src.lamports -= amount;
        const dst = from.get(keys[1] as string) ?? { owner: SYSTEM, lamports: 0n, data: new Uint8Array() };
        dst.lamports += amount;
        from.set(keys[1] as string, dst);
      } else if (program === ATA && data[0] === 1) {
        const [payer, ata, owner, mint] = keys as [string, string, string, string];
        if (!from.has(ata)) {
          const p = from.get(payer);
          if (!p || p.lamports < ATA_RENT) return '{"InstructionError":[0,"InsufficientFunds"]}';
          p.lamports -= ATA_RENT;
          from.set(ata, { owner: TOKEN_PROGRAM, lamports: ATA_RENT, data: tokenData(mint, owner, 0n) });
        }
      } else if (program === TOKEN_PROGRAM && data[0] === 12) {
        const amount = u64(view, 1);
        const src = from.get(keys[0] as string);
        const dst = from.get(keys[2] as string);
        if (!src || !dst) return '{"InstructionError":[0,"InvalidAccountData"]}';
        const sv = new DataView(src.data.buffer, src.data.byteOffset);
        const dv = new DataView(dst.data.buffer, dst.data.byteOffset);
        if (u64(sv, 64) < amount) return '{"InstructionError":[0,{"Custom":1}]}';
        sv.setBigUint64(64, u64(sv, 64) - amount, true);
        dv.setBigUint64(64, u64(dv, 64) + amount, true);
      }
    }
    return null;
  }

  const rpc: DeviceRpc = {
    endpoint: "https://send-a.test",
    getAccount: async (a) => info(a, state),
    getAccounts: async (list) => list.map((a) => info(a, state)),
    getProgramAccounts: async () => [],
    readVerified: async (list) => {
      const accounts = list.map((a) => info(a, state));
      return {
        accounts,
        read: {
          match: true,
          endpoints: ["https://send-a.test", "https://send-b.test"],
          // As the real client reports it: an entry per address, hashed with a presence tag.
          accounts: accounts.map((a, j) => {
            const data = a ? Uint8Array.from(atob(a.dataB64), (c) => c.charCodeAt(0)) : new Uint8Array();
            const tagged = new Uint8Array(data.length + 1);
            tagged[0] = a ? 1 : 0;
            tagged.set(data, 1);
            return { address: list[j] as Address, slot, dataHash: sha256Hex(tagged) };
          }),
        },
      };
    },
    getLatestBlockhash: async () => ({ blockhash: base58(Uint8Array.from({ length: 32 }, (_, i) => i + 1)), lastValidBlockHeight: 1_000_000_000, slot }),
    simulate: async (txB64, o): Promise<SimulationResult> => {
      const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(txB64), (c) => c.charCodeAt(0)));
      const copy = new Map([...state].map(([k, v]) => [k, { ...v, data: Uint8Array.from(v.data) }]));
      const touchesSquads = tx.message.staticAccountKeys.some((k) => k.toBase58() === multisig);
      const err = touchesSquads ? null : apply(copy, tx);
      if (touchesSquads && o.accounts) {
        // Deterministic post-simulation deposits for the two new accounts, never committed.
        for (const [address, lamports] of [
          [transactionPda(multisig, index + 1n), 2_000_000n],
          [proposalPda(multisig, index + 1n), 1_700_000n],
        ] as const) {
          if (tx.message.staticAccountKeys.some(key => key.toBase58() === address))
            copy.set(address, { owner: SQUADS_PROGRAM_ID, lamports, data: new Uint8Array() });
        }
      }
      return {
        err,
        logs: [],
        unitsConsumed: 30_000,
        slot,
        ...(err === null && o.accounts ? { accounts: o.accounts.map((a) => info(a, copy)) } : {}),
      };
    },
    send: async (txB64) => {
      sent.push(txB64);
      index += 1n;
      storeMultisig();
      const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(txB64), (c) => c.charCodeAt(0)));
      return base58(tx.signatures[0] ?? new Uint8Array(64));
    },
    getSignatureStatuses: async (sigs) => sigs.map((signature): SignatureStatus => ({ signature, slot, confirmationStatus: "confirmed", err: null })),
    confirm: async (signature) => {
      await new Promise((r) => setTimeout(r, options.confirmDelayMs ?? 600));
      return { signature, slot, confirmationStatus: "confirmed", err: null };
    },
  };
  return { rpc, multisig, vault, sent, read: (a) => state.get(a) };
}
