/**
 * Development chain: an in-memory stand-in for the device's two independent RPC endpoints, holding
 * the two accounts a creation reads (ProgramConfig and the creator's wallet account). Both
 * "endpoints" answer from this one state. `send` records the transaction and `confirm` answers after
 * a short delay. Release builds never import this module (see ../chain.ts).
 *
 * The page's `?fee=` sets the creation fee in lamports and `?slow=` the confirmation delay in ms.
 * `?chain=` picks an adverse case: `hang` (reads never answer), `down` (reads fail), `flaky` (the first
 * read answers, later ones fail), `split` (the two endpoints disagree).
 */
import type { AccountInfo, Address, Rpc, SignatureStatus } from "@opensquadron/contracts";
import { multisigPda, programConfigPda, SQUADS_PROGRAM_ID, sha256Hex } from "@opensquadron/txcheck";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { ChainState } from "../chain.ts";
import type { DeviceRpc } from "../engine.ts";

const SYSTEM = "11111111111111111111111111111111";
const SLOT = 318_204_551;
const TREASURY = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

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

/** ProgramConfig as the Squads program stores it: tag, authority, fee, treasury, reserved. */
function programConfigData(fee: bigint): Uint8Array {
  const out = new Uint8Array(144);
  out.set(sha256Hex(new TextEncoder().encode("account:ProgramConfig")).match(/../g)!.slice(0, 8).map((h) => parseInt(h, 16)), 0);
  new DataView(out.buffer).setBigUint64(40, fee, true);
  out.set(new PublicKey(TREASURY).toBytes(), 48);
  return out;
}

export interface CreateBank {
  rpc: DeviceRpc;
  endpoints: readonly [Rpc, Rpc];
  readonly reads: number;
  setFee(value: bigint): void;
  /** Transactions handed to `send`, base64, in order. */
  sent: string[];
}

/** The fixture projects the checked instruction into the SDK's Multisig account layout. */
function project(txB64: string) {
  const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(txB64), (c) => c.charCodeAt(0)));
  const key = tx.message.staticAccountKeys[1]!;
  const ix = tx.message.compiledInstructions[0]!.data;
  const n = new DataView(ix.buffer, ix.byteOffset).getUint32(11, true);
  const lockAt = 15 + n * 33;
  const tag = sha256Hex(new TextEncoder().encode("account:Multisig")).slice(0, 16).match(/../g)!.map((h) => parseInt(h, 16));
  const data = Uint8Array.from([
    ...tag, ...key.toBytes(), ...new Uint8Array(32), ...ix.slice(9, 11), ...ix.slice(lockAt, lockAt + 4),
    ...new Uint8Array(16), ...ix.slice(lockAt + 4, -1), 255, ...ix.slice(11, lockAt),
  ]);
  const address = multisigPda(key.toBase58());
  const rent = BigInt(data.length + 128) * 6960n;
  const info: AccountInfo = { address, owner: SQUADS_PROGRAM_ID, dataB64: b64(data), slot: SLOT, executable: false, lamports: rent.toString() };
  return { info, rent, signature: base58(tx.signatures[0]!) };
}

export function createBank(o: { creator: Address | null; fee: bigint; confirmDelayMs: number; chain?: string | null; balance?: bigint }): CreateBank {
  const config = programConfigPda();
  const accounts = new Map<Address, { owner: Address; lamports: bigint; data: Uint8Array }>();
  let fee = o.fee;
  const setFee = (value: bigint) => {
    fee = value;
    accounts.set(config, { owner: SQUADS_PROGRAM_ID, lamports: 1_000_000n, data: programConfigData(fee) });
  };
  setFee(fee);
  const balance = o.balance ?? 5_000_000_000n;
  if (o.creator) accounts.set(o.creator, { owner: SYSTEM, lamports: balance, data: new Uint8Array() });
  const sent: string[] = [];
  const landed = new Map<string, AccountInfo>();
  const pending = new Set<string>();
  const storageKey = "s04.harness.ledger." + (o.creator ?? "");
  if (typeof window !== "undefined") {
    const rows = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]") as [string, AccountInfo][];
    for (const [key, account] of rows) landed.set(key, account);
  }
  let reads = 0;
  const info = (address: Address): AccountInfo | null => {
    for (const item of landed.values()) if (item.address === address) return item;
    const e = accounts.get(address);
    return e ? { address, owner: e.owner, lamports: e.lamports.toString(), executable: false, dataB64: b64(e.data), slot: SLOT } : null;
  };
  const rpc: DeviceRpc = {
    endpoint: "bank:one",
    getAccount: async (a) => info(a),
    getAccounts: async (list) => list.map(info),
    getProgramAccounts: async () => [],
    readVerified: async (list) => {
      reads += 1;
      if (o.chain === "hang") return new Promise(() => undefined);
      if (o.chain === "down" || (o.chain === "flaky" && reads > 1)) throw new Error("The read failed.");
      const read = list.map(info);
      return {
        accounts: read,
        read: {
          match: o.chain !== "split",
          endpoints: ["bank:one", "bank:two"],
          accounts: read.map((a, j) => {
            const data = a ? Uint8Array.from(atob(a.dataB64), (c) => c.charCodeAt(0)) : new Uint8Array();
            const tagged = new Uint8Array(data.length + 1);
            tagged[0] = a ? 1 : 0;
            tagged.set(data, 1);
            return { address: list[j] as Address, slot: SLOT, dataHash: sha256Hex(tagged) };
          }),
        },
      };
    },
    getLatestBlockhash: async () => ({ blockhash: base58(Uint8Array.from({ length: 32 }, (_, i) => i + 1)), lastValidBlockHeight: 1_000_000_000, slot: SLOT }),
    simulate: async (tx) => {
      const { info: after, rent } = project(tx);
      const remainder = balance - fee - rent - 10_000n;
      if (!o.creator || remainder < 0n) return { err: "InsufficientFundsForRent", logs: [], slot: SLOT };
      return { err: null, logs: [], slot: SLOT, accounts: [{ ...info(o.creator)!, lamports: remainder.toString() }, after] };
    },
    send: async (txB64) => {
      const { signature, info: created } = project(txB64);
      if (!pending.has(signature)) {
        pending.add(signature);
        sent.push(txB64);
        // Only the harness's public account and id survive a reload. Never persist signed wire bytes.
        landed.set(signature, created);
        if (typeof window !== "undefined") sessionStorage.setItem(storageKey, JSON.stringify([...landed]));
        setTimeout(() => pending.delete(signature), o.confirmDelayMs);
      }
      return signature;
    },
    getSignatureStatuses: async (sigs) => sigs.map((signature): SignatureStatus | null => landed.has(signature) && !pending.has(signature)
      ? { signature, slot: SLOT, confirmationStatus: "confirmed", err: null } : null),
    checkBlockhashExpiry: async () => ({ state: "valid", blockHeight: 500, heights: [500, 500], slots: [SLOT, SLOT], endpoints: ["bank:one", "bank:two"] }),
    confirm: async (signature) => {
      await new Promise((r) => setTimeout(r, o.confirmDelayMs));
      return { signature, slot: SLOT, confirmationStatus: "confirmed", err: null };
    },
  };
  const other: Rpc = { ...rpc, endpoint: "bank:two", simulate: async (tx, options) => {
    const result = await rpc.simulate(tx, options);
    if (o.chain === "simulationSplit" && result.accounts?.[1]) result.accounts[1].lamports = "777";
    return result;
  } };
  return { rpc, sent, endpoints: [rpc, other], get reads() { return reads; }, setFee };
}

const banks = new Map<string, CreateBank>();

export function createDevChain(key: string | null): ChainState {
  const id = key ?? "";
  let bank = banks.get(id);
  if (!bank) {
    const q = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
    bank = createBank({ creator: key, fee: BigInt(q.get("fee") ?? "10000000"), balance: BigInt(q.get("balance") ?? "5000000000"), confirmDelayMs: Number(q.get("slow") ?? "500"), chain: q.get("chain") });
    banks.set(id, bank);
    if (typeof window !== "undefined") (window as unknown as { __opensquadronCreateBanks?: unknown }).__opensquadronCreateBanks = banks;
  }
  return { status: "ready", rpc: bank.rpc, endpoints: bank.endpoints };
}
