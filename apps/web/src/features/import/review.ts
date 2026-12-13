/** Import can display every decoder result, but it can propose only effects we can verify in full. */
import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Address, DecodedAction, Ix } from "@opensquadron/contracts";
import { compare, fromRaw } from "@opensquadron/risk";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { verifiedToken } from "../../data/live/tokens.ts";

export const SYSTEM = "11111111111111111111111111111111";
export const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const tokenProgram = (p: string) => p === TOKEN_PROGRAM || p === TOKEN_2022_PROGRAM;
export const fromB64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

export function sameInstructions(a: readonly Ix[], b: readonly Ix[]): boolean {
  return a.length === b.length && a.every((ix, i) => {
    const other = b[i]!;
    return ix.programId === other.programId && ix.dataB64 === other.dataB64 && ix.keys.length === other.keys.length &&
      ix.keys.every((key, j) => key.pubkey === other.keys[j]!.pubkey && key.isSigner === other.keys[j]!.isSigner && key.isWritable === other.keys[j]!.isWritable);
  });
}

const BAD_FLAGS = "The account permissions or transfer bytes do not match a supported transfer.";
const UNSUPPORTED = "Import supports SOL and checked token transfers. Remove other instructions in the source app.";
const BAD_TARGET = "The recipient must be different from the source vault and squadron.";

/** Validate the decoder result against instruction operands and actual flags, never a dApp description. */
export function restrictionFor(instructions: readonly Ix[], actions: readonly DecodedAction[], vault: string, multisig: string): string | null {
  if (instructions.length !== actions.length) return UNSUPPORTED;
  let transfers = 0;
  const accounts = new Map<string, { mint: string; program: string; used: boolean }>();
  for (const [index, ix] of instructions.entries()) {
    const action = actions[index]!;
    const bytes = fromB64(ix.dataB64);
    const key = (i: number) => ix.keys[i]!.pubkey;
    const shape = (...flags: string[]) => flags.length === ix.keys.length &&
      flags.every((expected, i) => expected === (ix.keys[i]!.isSigner ? "s" : "") + (ix.keys[i]!.isWritable ? "w" : ""));
    if (action.kind === "memo") {
      if (!shape() && !(shape("sw") && key(0) === vault)) return BAD_FLAGS;
      try {
        const memo = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (memo !== action.detail || /[\p{Cf}\p{Cc}]/u.test(memo)) return "Remove hidden characters from the memo before importing.";
      } catch { return "The memo contains unreadable text."; }
      continue;
    }
    if (ix.programId === ATA && action.kind === "token.account.create") {
      if (!shape("sw", "w", "", "", "", "") || key(0) !== vault || key(4) !== SYSTEM || !tokenProgram(key(5)) ||
          (bytes.length > 0 && (bytes.length !== 1 || bytes[0]! > 1)) ||
          associatedTokenAddress(key(2), key(3), key(5)) !== key(1) || accounts.has(key(1))) return BAD_FLAGS;
      if (key(2) === vault || key(2) === multisig) return BAD_TARGET;
      accounts.set(key(1), { mint: key(3), program: key(5), used: false });
      continue;
    }
    if (action.kind !== "transfer") return UNSUPPORTED;
    if (compare(action.amount, "0") <= 0) return "Each transfer must have a positive amount.";
    if (action.from === action.to || action.to === vault || action.to === multisig || action.to === SYSTEM) return BAD_TARGET;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (ix.programId === SYSTEM) {
      if (!shape("sw", "w") || key(0) !== vault || action.from !== vault || key(1) !== action.to || action.asset.mint !== "SOL" ||
          bytes.length !== 12 || view.getUint32(0, true) !== 2 || fromRaw(view.getBigUint64(4, true).toString(), 9) !== action.amount) return BAD_FLAGS;
    } else if (tokenProgram(ix.programId)) {
      if (!shape("w", "", "w", "sw") || key(3) !== vault || key(0) !== action.from || key(2) !== action.to ||
          key(1) !== action.asset.mint || bytes.length !== 10 || bytes[0] !== 12 || bytes[9] !== action.asset.decimals ||
          fromRaw(view.getBigUint64(1, true).toString(), action.asset.decimals) !== action.amount) return BAD_FLAGS;
      const known = verifiedToken(action.asset.mint);
      if (known && action.asset.decimals !== known.decimals) return "This mint does not match its verified decimal precision.";
      const create = accounts.get(action.to);
      if (create) {
        if (create.mint !== action.asset.mint || create.program !== ix.programId) return BAD_FLAGS;
        create.used = true;
      }
    } else return UNSUPPORTED;
    transfers++;
  }
  if ([...accounts.values()].some((create) => !create.used)) return "A new token account has no matching transfer.";
  return transfers > 0 ? null : "Include a transfer from the selected vault.";
}

type Account = (address: Address) => AccountInfo | null;
type Transfer = Extract<DecodedAction, { kind: "transfer" }>;

export function accountOwner(info: AccountInfo, program: string, mint: string): Address | null {
  const data = fromB64(info.dataB64);
  if (info.owner !== program || info.executable || data.length !== 165 || data[108] !== 1 ||
      new PublicKey(data.subarray(0, 32)).toBase58() !== mint) return null;
  return new PublicKey(data.subarray(32, 64)).toBase58();
}

export function systemDestination(account: AccountInfo | null) {
  return !account || (account.owner === SYSTEM && !account.executable && account.dataB64 === "");
}

export interface Recipient {
  account: Address;
  owner: Address;
  createsAccount: boolean;
}

/** Decode account owners from verified bytes. Refuse unsupported token extensions and frozen accounts. */
export function inspectTransfer(action: Transfer, ix: Ix, instructions: readonly Ix[], account: Account, vault: Address, multisig: Address): Recipient {
  if (action.asset.mint === "SOL") {
    if (!systemDestination(account(action.to))) throw new Error("The SOL destination is a program or token account. Use a wallet or vault address.");
    return { account: action.to, owner: action.to, createsAccount: false };
  }
  const { mint, decimals } = action.asset;
  const info = account(mint);
  const bytes = fromB64(info?.dataB64 ?? "");
  if (!info || info.owner !== ix.programId || info.executable || bytes.length !== 82 || bytes[44] !== decimals || bytes[45] !== 1)
    throw new Error("The mint or decimal precision is invalid, or this token uses unsupported extensions.");
  const source = account(action.from);
  if (!source || accountOwner(source, ix.programId, mint) !== vault)
    throw new Error("The source token account is unavailable, frozen or owned by a different vault.");
  const create = instructions.find((candidate) => candidate.programId === ATA && candidate.keys[1]?.pubkey === action.to);
  const intended = create?.keys[2]?.pubkey;
  const dest = account(action.to);
  const owner = dest ? accountOwner(dest, ix.programId, mint) : intended;
  if (!owner || owner === SYSTEM || owner === vault || owner === multisig || (intended && (owner !== intended || !systemDestination(account(intended)))))
    throw new Error("Check the destination token account, owner and mint in the source app.");
  return { account: action.to, owner, createsAccount: !dest };
}
