/** Node test hosts only. Real decoded market, custody and oracle accounts from the package's
 * pinned recording, plus the synthetic Squads vault and its own position. */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { utils } from "@sqds/multisig";
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import type { CloseDraft } from "./close.ts";
import type { AccountInfo, PerpPosition, Rpc } from "@opensquadron/contracts";
import { sha256Hex } from "@opensquadron/txcheck";
import { localRpcFor } from "./fixturePort.ts";

const recording = JSON.parse(readFileSync(new URL(
  "../../../../../packages/venue-jupiter/src/read/fixtures/mainnet.json", import.meta.url,
), "utf8")) as { observedAt: number; accounts: Record<string, AccountInfo>; positionAddresses: string[] };
export const venueTime = () => recording.observedAt;

export function backed(bank: Rpc, read: (addresses: string[]) => Promise<(AccountInfo | null)[]>): Rpc {
  return {
    ...bank,
    async readVerified(addresses, opts) {
      const orig = await bank.readVerified(addresses, opts);
      const updates = await read(addresses);
      const accounts = orig.accounts.map((a, i) => updates[i] ?? a);
      return { accounts, read: { ...orig.read, accounts: accounts.map((account, i) => {
        if (!updates[i] || !account) return orig.read.accounts[i]!;
        return { address: addresses[i]!, slot: account.slot,
          dataHash: sha256Hex(Buffer.concat([Buffer.from([1]), Buffer.from(account.dataB64, "base64")])) };
      }) } };
    },
  };
}

export function jupiterSource(bank: Rpc, position: PerpPosition): Rpc {
  return backed(bank, async addresses => {
    const local = await localRpcFor(position).getAccount(position.account);
    return addresses.map(address => address === position.account ? local :
      recording.positionAddresses.includes(address) ? null : recording.accounts[address] ?? null);
  });
}

/** Independent SDK serialization of the exact reviewed instructions vs the transmitted bytes. */
export function assertSdkClose(draft: CloseDraft, sent: string[]) {
  const vaultPda = new PublicKey(draft.env.vault);
  const message = new TransactionMessage({
    payerKey: vaultPda, recentBlockhash: PublicKey.default.toBase58(),
    instructions: draft.plan.instructions.map(ix => new TransactionInstruction({
      programId: new PublicKey(ix.programId), keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
      data: Buffer.from(ix.dataB64, "base64"),
    })),
  });
  const expected = utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: [], vaultPda });
  assert.equal(sent.length, 1);
  const tx = VersionedTransaction.deserialize(Buffer.from(sent[0]!, "base64"));
  const ix = tx.message.compiledInstructions.filter(i => tx.message.staticAccountKeys[i.programIdIndex]?.toBase58() === SQUADS_PROGRAM_ID);
  assert.deepEqual(ix.map(i => squadsInstructionName(Uint8Array.from(i.data))), ["vault_transaction_create", "proposal_create"]);
  const bytes = Buffer.from(ix[0]!.data);
  assert.equal(bytes[8], draft.env.vaultIndex);
  assert.equal(bytes[9], 0);
  assert.deepEqual(bytes.subarray(14, 14 + bytes.readUInt32LE(10)), Buffer.from(expected));
}
