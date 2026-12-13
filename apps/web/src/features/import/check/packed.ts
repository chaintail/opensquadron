/** Independent SPL layout fixtures. The local instructions and account images use the installed library. */
import {
  ACCOUNT_SIZE, AccountLayout, AccountState, AccountType, ExtensionType, IMMUTABLE_OWNER_SIZE, MintLayout,
  TOKEN_2022_PROGRAM_ID as program, createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction, getAccountLen, getAssociatedTokenAddressSync, getImmutableOwner, unpackAccount,
} from "@solana/spl-token";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { first } from "./payments.ts";

export const fixtureMint = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => 120 + i));
export const units = 9_007_199_254_740_993n;
export const fixtureDecimals = 6;
export const token2022 = program.toBase58();
const zero = PublicKey.default;

export function mintData() {
  const bytes = Buffer.alloc(MintLayout.span);
  MintLayout.encode({
    mintAuthorityOption: 0, mintAuthority: zero, supply: units * 3n, decimals: fixtureDecimals,
    isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: zero,
  }, bytes);
  return bytes;
}

export function tokenData(owner: string, amount: bigint, immutable = true) {
  const bytes = Buffer.alloc(getAccountLen(immutable ? [ExtensionType.ImmutableOwner] : []));
  AccountLayout.encode({
    mint: fixtureMint, owner: new PublicKey(owner), amount, delegateOption: 0, delegate: zero,
    state: AccountState.Initialized, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
    closeAuthorityOption: 0, closeAuthority: zero,
  }, bytes);
  if (immutable) {
    bytes[ACCOUNT_SIZE] = AccountType.Account;
    bytes.writeUInt16LE(ExtensionType.ImmutableOwner, ACCOUNT_SIZE + 1);
    bytes.writeUInt16LE(IMMUTABLE_OWNER_SIZE, ACCOUNT_SIZE + 3);
    const parsed = unpackAccount(zero, { owner: program, data: bytes, lamports: 2_074_080, executable: false }, program);
    if (!getImmutableOwner(parsed)) throw new Error("SPL could not decode the fixture.");
  }
  return bytes;
}

export interface PackedOptions {
  create?: boolean;
  arbitraryRecipient?: boolean;
  baseRecipient?: boolean;
  baseSource?: boolean;
  version?: "legacy" | "v0";
}

export function packedPayment(vault: string, options: PackedOptions = {}) {
  const payer = new PublicKey(vault);
  const owner = new PublicKey(first);
  const source = getAssociatedTokenAddressSync(fixtureMint, payer, true, program);
  const target = options.arbitraryRecipient
    ? new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => 201 + i))
    : getAssociatedTokenAddressSync(fixtureMint, owner, true, program);
  const rows = new Map<string, { owner: string; data: Buffer }>();
  rows.set(fixtureMint.toBase58(), { owner: token2022, data: mintData() });
  rows.set(source.toBase58(), { owner: token2022, data: tokenData(vault, units + 11n, !options.baseSource) });
  if (!options.create) rows.set(target.toBase58(), { owner: token2022, data: tokenData(first, 103n, !options.baseRecipient) });
  const instructions = [
    ...(options.create ? [createAssociatedTokenAccountIdempotentInstruction(payer, target, owner, fixtureMint, program)] : []),
    createTransferCheckedInstruction(source, fixtureMint, target, payer, units, fixtureDecimals, [], program),
  ];
  const builder = new TransactionMessage({ payerKey: payer, instructions, recentBlockhash: zero.toBase58() });
  const message = options.version === "legacy" ? builder.compileToLegacyMessage() : builder.compileToV0Message();
  return { vault, mint: fixtureMint.toBase58(), owner: first, source: source.toBase58(), target: target.toBase58(),
    instructions, builder, message, rows, transaction: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64") };
}
export type PackedPayment = ReturnType<typeof packedPayment>;
