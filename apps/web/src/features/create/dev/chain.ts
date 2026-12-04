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
import type { AccountInfo, Address, SignatureStatus } from "@opensquadron/contracts";
import { programConfigPda, SQUADS_PROGRAM_ID, sha256Hex } from "@opensquadron/txcheck";
import { PublicKey } from "@solana/web3.js";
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
  /** Transactions handed to `send`, base64, in order. */
  sent: string[];
}

export function createBank(o: { creator: Address | null; fee: bigint; confirmDelayMs: number; chain?: string | null }): CreateBank {
  const config = programConfigPda();
  const accounts = new Map<Address, { owner: Address; lamports: bigint; data: Uint8Array }>();
  accounts.set(config, { owner: SQUADS_PROGRAM_ID, lamports: 1_000_000n, data: programConfigData(o.fee) });
  if (o.creator) accounts.set(o.creator, { owner: SYSTEM, lamports: 5_000_000_000n, data: new Uint8Array() });
  const sent: string[] = [];
  let reads = 0;
  const info = (address: Address): AccountInfo | null => {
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
    simulate: async () => ({ err: null, logs: [], unitsConsumed: 30_000, slot: SLOT }),
    send: async (txB64) => {
      sent.push(txB64);
      const bytes = Uint8Array.from(atob(txB64), (c) => c.charCodeAt(0));
      // The first signature of a transaction is its id; the wallet double leaves it zero, so the hash stands in.
      return base58(Uint8Array.from((sha256Hex(bytes).match(/../g) ?? []).map((h) => parseInt(h, 16)).concat(new Array(32).fill(7)).slice(0, 64)));
    },
    getSignatureStatuses: async (sigs) => sigs.map((signature): SignatureStatus => ({ signature, slot: SLOT, confirmationStatus: "confirmed", err: null })),
    confirm: async (signature) => {
      await new Promise((r) => setTimeout(r, o.confirmDelayMs));
      return { signature, slot: SLOT, confirmationStatus: "confirmed", err: null };
    },
  };
  return { rpc, sent };
}

const banks = new Map<string, CreateBank>();

export function createDevChain(key: string | null): ChainState {
  const id = key ?? "";
  let bank = banks.get(id);
  if (!bank) {
    const q = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
    bank = createBank({ creator: key, fee: BigInt(q.get("fee") ?? "10000000"), confirmDelayMs: Number(q.get("slow") ?? "500"), chain: q.get("chain") });
    banks.set(id, bank);
    if (typeof window !== "undefined") (window as unknown as { __opensquadronCreateBanks?: unknown }).__opensquadronCreateBanks = banks;
  }
  return { status: "ready", rpc: bank.rpc };
}
