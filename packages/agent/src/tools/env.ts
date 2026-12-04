/**
 * The build environment of the proposal the agent sizes: the squadron's next transaction index, the vault
 * and the addresses Squads derives from them. Read from the snapshot the run took, never from a prepared
 * transaction.
 */
import type { BuildEnv, SquadronSnapshot, U64 } from "@opensquadron/contracts";
import { ephemeralSignerPda, transactionPda, vaultPda } from "@opensquadron/txcheck";

/** Ephemeral signer addresses offered to venue builders. */
export const EPHEMERAL_SIGNERS = 4;

/** The index the next proposal is created at. */
export function nextTransactionIndex(snapshot: SquadronSnapshot): U64 {
  return (BigInt(snapshot.transactionIndex) + 1n).toString();
}

export function buildEnv(snapshot: SquadronSnapshot, vaultIndex: number): BuildEnv {
  const transactionIndex = nextTransactionIndex(snapshot);
  const transaction = transactionPda(snapshot.multisig, BigInt(transactionIndex));
  const vault = snapshot.vaults.find((v) => v.index === vaultIndex)?.address ?? vaultPda(snapshot.multisig, vaultIndex);
  return {
    multisig: snapshot.multisig,
    vault,
    vaultIndex,
    transactionIndex,
    transactionPda: transaction,
    ephemeralSigners: Array.from({ length: EPHEMERAL_SIGNERS }, (_, i) => ephemeralSignerPda(transaction, i)),
    timeLockSec: snapshot.timeLockSec,
  };
}
