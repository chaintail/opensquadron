/** Read-only transaction evidence. Never used to authorize payments or value a portfolio. */
import type { RpcTransaction, SquadronSnapshot } from "@opensquadron/contracts";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { compare, fromRaw, subtract } from "@opensquadron/risk";
import { vaultPda } from "@opensquadron/squads";
import { associatedTokenAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, type HistoryBalance, type StaticHistoryHeader } from "@opensquadron/solana";
import { decodeBase58, isAddress } from "../../app/address.ts";
import type { AccountBalance } from "../../data/api/index.ts";

export type Vault = SquadronSnapshot["vaults"][number];
type TokenTarget = {
  kind: "token"; address: string; owner: string; mint: string; decimals: number; program: string;
  associated: boolean; slot: number; frozen: boolean;
};
export type TransferTarget = { kind: "sol"; address: string } | TokenTarget;

export function transferVaults(snapshot: Pick<SquadronSnapshot, "multisig" | "vaults">, multisig: string, filter: number | "all"): Vault[] {
  const { vaults } = snapshot;
  if (!isAddress(multisig) || multisig !== snapshot.multisig || new Set(vaults.map(v => v.index)).size !== vaults.length) return [];
  return vaults.filter(v => (filter === "all" || v.index === filter) && Number.isInteger(v.index)
    && v.index >= 0 && v.index <= 255 && vaultPda(multisig, v.index) === v.address).sort((a, b) => a.index - b.index);
}

/** Do not infer a held token account from a mint, symbol or ATA derivation alone. */
export function tokenTargets(vault: Vault, rows: readonly AccountBalance[]): TokenTarget[] | null {
  const targets: TokenTarget[] = [];
  const seen = new Set<string>();
  for (const { asset, amount, tokenAccount: proof, holder, owner, vaultIndex } of rows) {
    if (holder !== "vault" || owner !== vault.address || vaultIndex !== vault.index ||
      typeof amount !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(amount) || BigInt(amount) > 0xffff_ffff_ffff_ffffn) return null;
    if (asset.mint === "SOL" && !proof) continue;
    if (!proof || !isAddress(asset.mint) || !isAddress(proof.address)
      || [asset.mint, vault.address, proof.program].includes(proof.address) || seen.has(proof.address)
      || (proof.program !== TOKEN_PROGRAM && proof.program !== TOKEN_2022_PROGRAM)
      || !Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 255
      || !Number.isSafeInteger(proof.slot) || proof.slot <= 0
      || proof.associated !== (associatedTokenAddress(vault.address, asset.mint, proof.program) === proof.address)) return null;
    seen.add(proof.address);
    if (proof.state !== "initialized" && proof.state !== "frozen") continue;
    targets.push({
      kind: "token", address: proof.address, owner: vault.address, mint: asset.mint, decimals: asset.decimals, program: proof.program,
      associated: proof.associated, slot: proof.slot, frozen: proof.state === "frozen",
    });
  }
  return targets;
}

export function validTransferSignature(signature: string): boolean {
  if (signature.length < 64 || signature.length > 88) return false;
  const bytes = decodeBase58(signature);
  return bytes?.length === 64 && bytes.some(byte => byte !== 0);
}

/** Subtract integer units first. Never round away a small change between large balances. */
export function netChange(balance: Extract<HistoryBalance, { kind: "observed" }>, target: TransferTarget) {
  const { beforeRaw, afterRaw } = balance;
  const direction = compare(afterRaw, beforeRaw);
  const raw = direction < 0 ? subtract(beforeRaw, afterRaw) : subtract(afterRaw, beforeRaw);
  return {
    raw, sign: direction === 0 ? "" : direction > 0 ? "+" : "−",
    amount: fromRaw(raw, target.kind === "sol" ? 9 : target.decimals),
  };
}

export type TransferEvidence =
  | { kind: "instruction"; direction: "Incoming" | "Outgoing"; amount: string; raw: string; source: string; destination: string }
  | { kind: "failed" | "unknown" | "unrelated"; reason: string };

function unknown(reason: string): TransferEvidence {
  return { kind: "unknown", reason };
}

/**
 * One top-level System Transfer or Token TransferChecked, with only its exact
 * keys and no lookups or inner calls. TransferChecked's signer can be a delegate.
 * https://docs.rs/solana-system-interface/latest/src/solana_system_interface/instruction.rs.html
 * https://docs.rs/spl-token-interface/latest/src/spl_token_interface/instruction.rs.html
 * https://docs.rs/spl-token-2022-interface/latest/src/spl_token_2022_interface/instruction.rs.html
 */
export function directTransfer(tx: RpcTransaction, header: StaticHistoryHeader | null, target: TransferTarget): TransferEvidence {
  const { meta, transaction: { signatures, message: { accountKeys: keys, instructions } } } = tx;
  if (!meta || meta.err === undefined) return unknown("The execution result is unavailable.");
  if (meta.err !== null) return { kind: "failed", reason: "This transaction failed. No transfer is shown." };
  if (!header || meta.loadedAddresses?.writable?.length || meta.loadedAddresses?.readonly?.length)
    return unknown("Transfer accounts are unknown. This message uses address lookups or lacks complete account details.");
  if (!keys.includes(target.address)) return { kind: "unrelated", reason: "This transaction does not reference the selected account." };
  if (!meta.innerInstructions) return unknown("Inner instruction history is unavailable.");
  const ix = instructions[0];
  if (meta.innerInstructions.length || instructions.length !== 1 || !ix)
    return unknown("This check identifies the transfer accounts only for a single direct instruction.");

  const token = target.kind === "token";
  const { numRequiredSignatures: signed, numReadonlySignedAccounts: readSigners, numReadonlyUnsignedAccounts: readonly } = header;
  // The only signer pays fees and is either the SOL source or the token authority.
  const program = token ? target.program : SystemProgram.programId.toBase58();
  if ((token && program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) || keys[ix.programIdIndex] !== program)
    return unknown("This is not a direct transfer for the selected asset and program.");
  if (keys.length !== (token ? 5 : 3) || new Set(keys).size !== keys.length || ix.accounts.length !== (token ? 4 : 2)
    || signed !== 1 || signatures.length !== 1 || readSigners !== 0 || readonly !== (token ? 2 : 1)
    || !PublicKey.isOnCurve(keys[0]!) || !validTransferSignature(signatures[0]!) || ix.data.length > 17)
    return unknown("The instruction or its account permissions are outside the supported format.");

  const bytes = decodeBase58(ix.data);
  const [from, second, to, authority] = ix.accounts;
  if (!bytes || from === undefined || second === undefined) return unknown("The instruction data is incomplete.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let raw: bigint;
  if (token) {
    if (bytes.length !== 10 || bytes[0] !== 12 || bytes[9] !== target.decimals || keys[second] !== target.mint
      || to === undefined || from === to || ![1, 2].includes(from) || ![1, 2].includes(to) || authority !== 0
      || second < 3 || ix.programIdIndex < 3 || second === ix.programIdIndex)
      return unknown("The checked transfer, mint, precision or account permissions do not match.");
    raw = view.getBigUint64(1, true);
  } else {
    if (bytes.length !== 12 || view.getUint32(0, true) !== 2 || from !== 0 || second !== 1 || ix.programIdIndex !== 2)
      return unknown("This is not a simple SOL transfer with a signing source.");
    raw = view.getBigUint64(4, true);
  }
  const source = keys[from]!;
  const destination = keys[token ? to! : second]!;
  if (source !== target.address && destination !== target.address)
    return { kind: "unrelated", reason: "The selected account is neither the source nor the destination." };
  if (raw === 0n) return unknown("A zero-value instruction does not show a payment.");
  return {
    kind: "instruction", direction: destination === target.address ? "Incoming" : "Outgoing",
    amount: fromRaw(raw.toString(), token ? target.decimals : 9), raw: raw.toString(), source, destination,
  };
}
