/** Independent verification for a stored Token-2022 payment. No website or import state is available here. */
import type { Address, DecodedAction, Ix, Rpc } from "@opensquadron/contracts";
import { decodeInstructions, EndpointMismatchError } from "@opensquadron/decode";
import { TOKEN_2022_PROGRAM, checkEndpointPair } from "@opensquadron/solana";
import { sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { ATA, fromB64, inspectTransfer, restrictionFor } from "../import/review.ts";
import type { Recipient } from "../import/review.ts";
import type { PayloadDecoder } from "./engine.ts";

type Transfer = Extract<DecodedAction, { kind: "transfer" }>;
type Transaction = Extract<Parameters<PayloadDecoder>[0], { kind: "vault" }>;
type Payment = {
  action: number;
  program: Address;
  from: Address;
  account: Address;
  owner: Address;
  createsAccount: boolean;
  mint: Address;
  decimals: number;
  amount: string;
} & NonNullable<Recipient["token2022"]>;

export interface TokenPayments {
  lines: Payment[];
  digest: string;
  slot: number;
}

class UnsafePayment extends Error {}
const invalid = "Ask for a checked Token-2022 payment from this vault with a base mint and supported token accounts.";
const checked = (ix: Ix) => ix.programId === TOKEN_2022_PROGRAM && fromB64(ix.dataB64)[0] === 12;

/** Inspect the exact checked transfer and any associated setup. Leave unrelated venue instructions to their own decoders. */
export async function readTokenPayments(
  tx: Transaction, instructions: Ix[], context: Parameters<PayloadDecoder>[2], reads: Rpc,
) {
  const transfers = instructions.filter(checked);
  if (!transfers.length) return null;
  const destinations = new Set(transfers.map(ix => ix.keys[2]?.pubkey));
  const selected = instructions.filter(ix => checked(ix) || (ix.programId === ATA && destinations.has(ix.keys[1]?.pubkey)));
  const { message, multisig, vaultIndex } = tx;
  const vault = vaultPda(multisig, vaultIndex);
  const readonly = message.numWritableNonSigners + 1;
  const readonlyLookup = message.accountKeys.length + message.addressTableLookups.reduce((n, l) => n + l.writableIndexes.length, 0);
  if (context.snapshot.multisig !== multisig || message.accountKeys[0] !== vault || message.numSigners !== 1 ||
      message.numWritableSigners !== 1 || tx.ephemeralSigners !== 0 ||
      message.instructions.some(ix => ix.programIdIndex < readonly ||
        (ix.programIdIndex >= message.accountKeys.length && ix.programIdIndex < readonlyLookup)))
    throw new UnsafePayment(invalid);
  const { actions } = decodeInstructions(selected);
  const error = restrictionFor(selected, actions, vault, multisig);
  if (error) throw new UnsafePayment(invalid);

  const addresses = [...new Set(selected.flatMap(ix => ix.keys.map(k => k.pubkey)))];
  const minContextSlot = Math.max(context.minContextSlot, context.transaction.slot);
  const { read, accounts } = await reads.readVerified(addresses, { commitment: "confirmed", minContextSlot });
  if (!read.match || !checkEndpointPair(...read.endpoints).ok ||
      read.endpoints.join("\n") !== context.endpoints?.join("\n")) throw new EndpointMismatchError();
  if (read.accounts.length !== addresses.length || read.accounts.some((a, i) =>
    a.address !== addresses[i] || !Number.isSafeInteger(a.slot) || a.slot < minContextSlot))
    throw new UnsafePayment("The token accounts could not be verified at the proposal slot. Refresh the review.");
  const rows = new Map(addresses.map((k, i) => [k, accounts[i]!]));
  const byInstruction = new Map<Ix, Omit<Payment, "action">>();
  const bound = new Set<string>();
  const mints = new Set<string>();
  for (const [i, ix] of selected.entries()) {
    if (!checked(ix)) continue;
    const action = actions[i]!;
    if (action.kind !== "transfer") throw new UnsafePayment(invalid);
    const { from, asset, amount } = action;
    let recipient: Recipient;
    try {
      recipient = inspectTransfer(action, ix, selected, key => rows.get(key) ?? null, vault, multisig);
    } catch (error) {
      throw new UnsafePayment(error instanceof Error ? error.message : invalid);
    }
    const { account, owner, createsAccount, token2022 } = recipient;
    if (!token2022) throw new UnsafePayment(invalid);
    byInstruction.set(ix, { ...token2022, program: ix.programId, from, account, owner, createsAccount,
      mint: asset.mint, decimals: asset.decimals, amount });
    mints.add(asset.mint);
    for (const key of [from, account, asset.mint]) bound.add(key);
  }
  // Mint supply can change between slots. Bind everything else, including token balances,
  // control options, account existence, complete extension bytes and the provider pair.
  const state = [...bound].map(key => {
    const row = rows.get(key);
    if (!row) return [key, null];
    const bytes = fromB64(row.dataB64);
    if (mints.has(key)) bytes.fill(0, 36, 44);
    return [key, row.owner, row.executable, row.lamports, sha256Hex(bytes)];
  });
  const digest = sha256Hex(new TextEncoder().encode(JSON.stringify([read.endpoints, state])));
  const review: TokenPayments = { lines: [], digest, slot: Math.max(...read.accounts.map(a => a.slot)) };

  // Use the very same account images for the normal metadata decoder. A mixed
  // proposal can still need additional, independently verified metadata.
  const metadata: Rpc = {
    ...reads,
    async getAccounts(keys, options) {
      const missing = keys.filter(k => !rows.has(k));
      if (missing.length) {
        const extra = await reads.readVerified(missing, { ...options, minContextSlot });
        if (extra.read.endpoints.join("\n") !== read.endpoints.join("\n")) throw new EndpointMismatchError();
        missing.forEach((key, i) => rows.set(key, extra.accounts[i]!));
      }
      return keys.map(k => rows.get(k) ?? null);
    },
  };
  return {
    review, metadata,
    bind(ix: Ix, decoded: readonly DecodedAction[], action: number) {
      const line = byInstruction.get(ix);
      if (!line) return;
      const transfer = decoded[0];
      if (decoded.length !== 1 || transfer?.kind !== "transfer" || !matches(transfer, line))
        throw new UnsafePayment(invalid);
      review.lines.push({ ...line, action });
    },
  };
}

function matches(action: Transfer, line: Omit<Payment, "action">) {
  return action.from === line.from && action.to === line.account && action.asset.mint === line.mint &&
    action.asset.decimals === line.decimals && action.amount === line.amount;
}

/** Unknown blocks approve and execute, while reject and cancel retain every original byte. */
export function blockedPayments(error: unknown, instructions: Ix[]): Awaited<ReturnType<PayloadDecoder>> {
  if (!(error instanceof UnsafePayment)) throw error;
  return {
    actions: instructions.map(ix => ({
      kind: "unknown", programId: ix.programId, accounts: ix.keys,
      dataHex: [...fromB64(ix.dataB64)].map(b => b.toString(16).padStart(2, "0")).join(""),
    })),
    flags: [{ code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: { reason: error.message } }],
  };
}
