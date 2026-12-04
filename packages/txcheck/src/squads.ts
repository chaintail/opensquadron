/**
 * Squads v4 facts the verifier needs, written from the program source at 3a39735 and pinned by the
 * golden vectors: program ids, instruction discriminators, PDA seeds, account positions and the
 * Borsh layouts of the instruction arguments it decodes.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { Reader, addressBytes, hex, u64Le } from "./bytes.ts";

export const SQUADS_PROGRAM_ID: Address = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
export const SYSTEM_PROGRAM_ID: Address = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID: Address = "ComputeBudget111111111111111111111111111111";

/** sha256("global:<name>")[0..8] for every instruction of the Squads v4 program, in hex. */
export const SQUADS_DISCRIMINATORS = {
  program_config_init: "b8bcc6c3cd7c75d8",
  program_config_set_authority: "eef224b5208fd84b",
  program_config_set_multisig_creation_fee: "65a0f93f9ad7990d",
  program_config_set_treasury: "6f2ef37590bca26b",
  multisig_create: "7a4d509f54585ac5",
  multisig_create_v2: "32ddc75d28f58be9",
  multisig_add_member: "01dbd76cb8e5d608",
  multisig_remove_member: "d975b1d2b691da48",
  multisig_set_time_lock: "949a794dd4fe9b48",
  multisig_change_threshold: "8d2a0f7ea95c3eb5",
  multisig_set_config_authority: "8f5dc78f5ca9c1e8",
  multisig_set_rent_collector: "30cc4139d2469c4a",
  multisig_add_spending_limit: "0bf29f2a56c55973",
  multisig_remove_spending_limit: "e4c6886f7b04b271",
  config_transaction_create: "9bec57e4894b5127",
  config_transaction_execute: "7292f4bdfc8c2428",
  vault_transaction_create: "30fa4ea8d0e2dad3",
  transaction_buffer_create: "f5c9716c253f1d59",
  transaction_buffer_close: "11b6d0e48818b266",
  transaction_buffer_extend: "e69d433805eef592",
  vault_transaction_create_from_buffer: "de36954457f630e7",
  vault_transaction_execute: "c208a15799a419ab",
  batch_create: "c28e8d1137b914f8",
  batch_add_transaction: "5964e0124546364c",
  batch_execute_transaction: "ac2cb398157feab4",
  proposal_create: "dc3c49e01e6c4f9f",
  proposal_activate: "0b225cf89a1b336a",
  proposal_approve: "9025a488bcd82af8",
  proposal_reject: "f33e869ce66af687",
  proposal_cancel: "1b2a7fed26a354cb",
  proposal_cancel_v2: "cd29c23ddc8b10f7",
  spending_limit_use: "1039827fc1149b86",
  config_transaction_accounts_close: "50cb54359770bbba",
  vault_transaction_accounts_close: "c447bbb00223aaa5",
  vault_batch_transaction_account_close: "8612136a814461f7",
  batch_accounts_close: "dac407af82660bff",
} as const;

export type SquadsInstructionName = keyof typeof SQUADS_DISCRIMINATORS;

const BY_DISCRIMINATOR = new Map<string, SquadsInstructionName>(
  (Object.entries(SQUADS_DISCRIMINATORS) as [SquadsInstructionName, string][]).map(([name, d]) => [d, name]),
);

/** The instruction name for Squads instruction data, or null for an unknown discriminator. */
export function squadsInstructionName(data: Uint8Array): SquadsInstructionName | null {
  if (data.length < 8) return null;
  return BY_DISCRIMINATOR.get(hex(data.subarray(0, 8))) ?? null;
}

/** Instructions that cast or withdraw a vote. */
export const VOTE_INSTRUCTIONS: readonly SquadsInstructionName[] = [
  "proposal_approve",
  "proposal_reject",
  "proposal_cancel",
  "proposal_cancel_v2",
];
/** Instructions that execute an approved transaction or use a pre-authorised limit. */
export const EXECUTE_INSTRUCTIONS: readonly SquadsInstructionName[] = [
  "vault_transaction_execute",
  "config_transaction_execute",
  "batch_execute_transaction",
  "spending_limit_use",
];
/** Instructions that create a multisig, change one, or administer the program. */
export const CONFIG_INSTRUCTIONS: readonly SquadsInstructionName[] = [
  "config_transaction_create",
  "multisig_create",
  "multisig_create_v2",
  "multisig_add_member",
  "multisig_remove_member",
  "multisig_set_time_lock",
  "multisig_change_threshold",
  "multisig_set_config_authority",
  "multisig_set_rent_collector",
  "multisig_add_spending_limit",
  "multisig_remove_spending_limit",
  "program_config_init",
  "program_config_set_authority",
  "program_config_set_multisig_creation_fee",
  "program_config_set_treasury",
];

// ---- PDAs (all seeds start with b"multisig") ----

const enc = new TextEncoder();
const SEED_PREFIX = enc.encode("multisig");
const PROGRAM = new PublicKey(SQUADS_PROGRAM_ID);

function pda(seeds: Uint8Array[]): Address {
  return PublicKey.findProgramAddressSync(seeds, PROGRAM)[0].toBase58();
}

export function programConfigPda(): Address {
  return pda([SEED_PREFIX, enc.encode("program_config")]);
}
export function multisigPda(createKey: Address): Address {
  return pda([SEED_PREFIX, enc.encode("multisig"), addressBytes(createKey)]);
}
export function vaultPda(multisig: Address, index: number): Address {
  return pda([SEED_PREFIX, addressBytes(multisig), enc.encode("vault"), Uint8Array.of(index)]);
}
export function transactionPda(multisig: Address, index: bigint): Address {
  return pda([SEED_PREFIX, addressBytes(multisig), enc.encode("transaction"), u64Le(index)]);
}
export function proposalPda(multisig: Address, index: bigint): Address {
  return pda([SEED_PREFIX, addressBytes(multisig), enc.encode("transaction"), u64Le(index), enc.encode("proposal")]);
}
export function ephemeralSignerPda(transaction: Address, index: number): Address {
  return pda([SEED_PREFIX, addressBytes(transaction), enc.encode("ephemeral_signer"), Uint8Array.of(index)]);
}
export function transactionBufferPda(multisig: Address, creator: Address, bufferIndex: number): Address {
  return pda([SEED_PREFIX, addressBytes(multisig), enc.encode("transaction_buffer"), addressBytes(creator), Uint8Array.of(bufferIndex)]);
}
/** The buffer index whose PDA is `buffer`, or null when no index from 0 to 255 derives it. */
export function findTransactionBufferIndex(multisig: Address, creator: Address, buffer: Address): number | null {
  for (let i = 0; i < 256; i++) if (transactionBufferPda(multisig, creator, i) === buffer) return i;
  return null;
}

// ---- account positions ----

/** Fixed account names per instruction, in IDL order. Instructions not listed here are never accepted. */
export const SQUADS_ACCOUNTS: Partial<Record<SquadsInstructionName, readonly string[]>> = {
  multisig_create_v2: ["programConfig", "treasury", "multisig", "createKey", "creator", "systemProgram"],
  vault_transaction_create: ["multisig", "transaction", "creator", "rentPayer", "systemProgram"],
  vault_transaction_create_from_buffer: ["multisig", "transaction", "creator", "rentPayer", "systemProgram", "transactionBuffer", "bufferCreator"],
  config_transaction_create: ["multisig", "transaction", "creator", "rentPayer", "systemProgram"],
  proposal_create: ["multisig", "proposal", "creator", "rentPayer", "systemProgram"],
  proposal_approve: ["multisig", "member", "proposal"],
  proposal_reject: ["multisig", "member", "proposal"],
  proposal_cancel_v2: ["multisig", "member", "proposal", "systemProgram"],
  vault_transaction_execute: ["multisig", "proposal", "transaction", "member"],
  config_transaction_execute: ["multisig", "member", "proposal", "transaction", "rentPayer", "systemProgram"],
  transaction_buffer_create: ["multisig", "transactionBuffer", "creator", "rentPayer", "systemProgram"],
  transaction_buffer_extend: ["multisig", "transactionBuffer", "creator"],
  transaction_buffer_close: ["multisig", "transactionBuffer", "creator"],
  vault_transaction_accounts_close: ["multisig", "proposal", "transaction", "rentCollector", "systemProgram"],
  config_transaction_accounts_close: ["multisig", "proposal", "transaction", "rentCollector", "systemProgram"],
};

/** Instructions whose trailing accounts are passed on (execute) rather than fixed. */
export const HAS_REMAINING_ACCOUNTS: readonly SquadsInstructionName[] = ["vault_transaction_execute", "config_transaction_execute"];

// ---- argument layouts ----

export const MAX_BUFFER_SIZE = 10128;

export interface MultisigCreateV2Args {
  configAuthority: Address | null;
  threshold: number;
  members: { key: Address; mask: number }[];
  timeLock: number;
  rentCollector: Address | null;
  memo: string | null;
}
export interface VaultTransactionCreateArgs {
  vaultIndex: number;
  ephemeralSigners: number;
  transactionMessage: Uint8Array;
  memo: string | null;
}
export interface ProposalCreateArgs {
  transactionIndex: bigint;
  draft: boolean;
}
export interface ProposalVoteArgs {
  memo: string | null;
}
export interface TransactionBufferCreateArgs {
  bufferIndex: number;
  vaultIndex: number;
  finalBufferHash: Uint8Array;
  finalBufferSize: number;
  buffer: Uint8Array;
}
export interface ConfigTransactionCreateArgs {
  actions: { kind: number }[];
  memo: string | null;
}

export type SquadsArgs =
  | { name: "multisig_create_v2"; args: MultisigCreateV2Args }
  | { name: "vault_transaction_create" | "vault_transaction_create_from_buffer"; args: VaultTransactionCreateArgs }
  | { name: "proposal_create"; args: ProposalCreateArgs }
  | { name: "proposal_approve" | "proposal_reject" | "proposal_cancel_v2"; args: ProposalVoteArgs }
  | { name: "transaction_buffer_create"; args: TransactionBufferCreateArgs }
  | { name: "transaction_buffer_extend"; args: { buffer: Uint8Array } }
  | { name: "config_transaction_create"; args: ConfigTransactionCreateArgs }
  | {
      name: "vault_transaction_execute" | "config_transaction_execute" | "transaction_buffer_close" | "vault_transaction_accounts_close" | "config_transaction_accounts_close";
      args: null;
    };

function memo(r: Reader): string | null {
  return r.option("memo", () => r.string("memo"));
}

function configAction(r: Reader, i: number): { kind: number } {
  const kind = r.u8(`config action ${i}`);
  switch (kind) {
    case 0: // AddMember { key, permissions.mask }
      r.pubkey("new member");
      if (r.u8("permissions") > 7) r.fail("permission mask above 7");
      break;
    case 1: // RemoveMember
      r.pubkey("old member");
      break;
    case 2: // ChangeThreshold
      r.u16("new threshold");
      break;
    case 3: // SetTimeLock
      r.u32("new time lock");
      break;
    case 4: {
      // AddSpendingLimit
      r.pubkey("create key");
      r.u8("vault index");
      r.pubkey("mint");
      r.u64("amount");
      if (r.u8("period") > 3) r.fail("unknown spending limit period");
      r.vec("members", () => r.pubkey("member"));
      r.vec("destinations", () => r.pubkey("destination"));
      break;
    }
    case 5: // RemoveSpendingLimit
      r.pubkey("spending limit");
      break;
    case 6: // SetRentCollector
      r.option("rent collector", () => r.pubkey("rent collector"));
      break;
    default:
      r.fail(`unknown config action ${kind}`);
  }
  return { kind };
}

/** Decodes the arguments of an accepted Squads instruction; every data byte must be consumed. */
export function decodeSquadsArgs(name: SquadsInstructionName, data: Uint8Array, instruction: number): SquadsArgs {
  const r = new Reader(data, "instructionDataMalformed", instruction);
  r.pos = 8;
  let out: SquadsArgs;
  switch (name) {
    case "multisig_create_v2": {
      const configAuthority = r.option("config authority", () => r.pubkey("config authority"));
      const threshold = r.u16("threshold");
      const members = r.vec("members", () => ({ key: r.pubkey("member"), mask: r.u8("permissions") }));
      const timeLock = r.u32("time lock");
      const rentCollector = r.option("rent collector", () => r.pubkey("rent collector"));
      out = { name, args: { configAuthority, threshold, members, timeLock, rentCollector, memo: memo(r) } };
      break;
    }
    case "vault_transaction_create":
    case "vault_transaction_create_from_buffer": {
      const vaultIndex = r.u8("vault index");
      const ephemeralSigners = r.u8("ephemeral signers");
      const transactionMessage = r.bytesU32("transaction message").slice();
      out = { name, args: { vaultIndex, ephemeralSigners, transactionMessage, memo: memo(r) } };
      break;
    }
    case "proposal_create":
      out = { name, args: { transactionIndex: r.u64("transaction index"), draft: r.bool("draft") } };
      break;
    case "proposal_approve":
    case "proposal_reject":
    case "proposal_cancel_v2":
      out = { name, args: { memo: memo(r) } };
      break;
    case "transaction_buffer_create": {
      const bufferIndex = r.u8("buffer index");
      const vaultIndex = r.u8("vault index");
      const finalBufferHash = r.take(32, "final buffer hash").slice();
      const finalBufferSize = r.u16("final buffer size");
      const buffer = r.bytesU32("buffer").slice();
      out = { name, args: { bufferIndex, vaultIndex, finalBufferHash, finalBufferSize, buffer } };
      break;
    }
    case "transaction_buffer_extend":
      out = { name, args: { buffer: r.bytesU32("buffer").slice() } };
      break;
    case "config_transaction_create": {
      const actions = r.vec("actions", (i) => configAction(r, i));
      out = { name, args: { actions, memo: memo(r) } };
      break;
    }
    case "vault_transaction_execute":
    case "config_transaction_execute":
    case "transaction_buffer_close":
    case "vault_transaction_accounts_close":
    case "config_transaction_accounts_close":
      out = { name, args: null };
      break;
    default:
      return r.fail(`no layout for ${name}`);
  }
  r.end("the instruction arguments");
  return out;
}

// ---- the vault transaction message (compact SmallVec encoding) ----

export interface VaultMessage {
  numSigners: number;
  numWritableSigners: number;
  numWritableNonSigners: number;
  accountKeys: Address[];
  instructions: { programIdIndex: number; accountIndexes: number[]; data: Uint8Array }[];
  addressTableLookups: { accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }[];
}

/**
 * Decodes the `transaction_message` argument of `vault_transaction_create`: u8 header fields, then
 * SmallVec<u8, Pubkey> keys, SmallVec<u8, instruction> with SmallVec<u16, u8> data, then
 * SmallVec<u8, lookup>. Index bounds follow the program's own validation at create time.
 */
export function decodeVaultMessage(bytes: Uint8Array, instruction: number): VaultMessage {
  const r = new Reader(bytes, "innerMessageMalformed", instruction);
  const numSigners = r.u8("signer count");
  const numWritableSigners = r.u8("writable signer count");
  const numWritableNonSigners = r.u8("writable non-signer count");
  const nKeys = r.u8("account key count");
  const accountKeys: Address[] = [];
  for (let i = 0; i < nKeys; i++) accountKeys.push(r.pubkey(`account key ${i}`));
  const nIx = r.u8("instruction count");
  const instructions: VaultMessage["instructions"] = [];
  for (let i = 0; i < nIx; i++) {
    const programIdIndex = r.u8(`instruction ${i} program index`);
    const accountIndexes = Array.from(r.take(r.u8(`instruction ${i} account count`), `instruction ${i} accounts`));
    const data = r.take(r.u16(`instruction ${i} data length`), `instruction ${i} data`).slice();
    instructions.push({ programIdIndex, accountIndexes, data });
  }
  const nLookups = r.u8("lookup count");
  const addressTableLookups: VaultMessage["addressTableLookups"] = [];
  for (let i = 0; i < nLookups; i++) {
    const accountKey = r.pubkey(`lookup ${i}`);
    const writableIndexes = Array.from(r.take(r.u8(`lookup ${i} writable count`), `lookup ${i} writable`));
    const readonlyIndexes = Array.from(r.take(r.u8(`lookup ${i} readonly count`), `lookup ${i} readonly`));
    addressTableLookups.push({ accountKey, writableIndexes, readonlyIndexes });
  }
  r.end("the vault message");

  if (numSigners > nKeys) r.fail("more signers than keys");
  if (numWritableSigners > numSigners) r.fail("more writable signers than signers");
  if (numWritableNonSigners > nKeys - numSigners) r.fail("more writable non-signers than non-signers");
  let loaded = 0;
  for (const l of addressTableLookups) loaded += l.writableIndexes.length + l.readonlyIndexes.length;
  const total = nKeys + loaded;
  instructions.forEach((ix, i) => {
    if (ix.programIdIndex >= total) r.fail(`instruction ${i} program index out of range`);
    for (const a of ix.accountIndexes) if (a >= total) r.fail(`instruction ${i} account index out of range`);
  });
  return { numSigners, numWritableSigners, numWritableNonSigners, accountKeys, instructions, addressTableLookups };
}
