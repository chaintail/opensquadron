/** Offline projection of the read-only SDK evidence. No history RPC or signer. */
import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { proposalPda, transactionPda, vaultPda, SYSTEM_PROGRAM_ID, type NonceEvidence } from "@opensquadron/squads";
import { encodeVaultMessage } from "@opensquadron/txcheck";
import { PublicKey } from "@solana/web3.js";

export const nonceAccount = new PublicKey(new Uint8Array(32).fill(111)).toBase58();
export const recordID = "1".repeat(63) + "2";

export function instructions(s: SquadronSnapshot, proposals: ProposalView[], state = "pass") {
  for (const p of proposals) {
    p.pdas = { proposal: proposalPda(s.multisig, p.index), transaction: transactionPda(s.multisig, p.index) };
    if (p.kind !== "vault" || p.vaultIndex === undefined) continue;
    const authorization = state === "nonce-mixed" && p.index === "5";
    const data = authorization
      ? [7, 0, 0, 0, ...new PublicKey(s.members[0]!.key).toBytes()]
      : [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
    const bytes = encodeVaultMessage({
      numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
      accountKeys: [vaultPda(s.multisig, p.vaultIndex), authorization ? nonceAccount : p.creator, SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndexes: authorization ? [1, 0] : [0, 1], data: Uint8Array.from(data) }],
      addressTableLookups: [],
    });
    p.innerMessageB64 = state === "nonce-malformed" && p.index === "6" ? "AAAA" : btoa(String.fromCharCode(...bytes));
    // The SDK's read-only history returns inner bytes before optional action decoding.
    p.actions = [];
    p.flags = [];
  }
}

export function evidence(s: SquadronSnapshot, proposals: ProposalView[], state = "pass"): NonceEvidence {
  if (state === "nonce-live" || state === "nonce-malformed") return {};
  const members = s.members.map(m => m.key);
  const authority = { address: nonceAccount, authority: members[0]!, nonce: new PublicKey(new Uint8Array(32).fill(17)).toBase58() };
  const mixed = state === "nonce-mixed";
  const incomplete = state === "nonce-missing" || mixed || state === "nonce-failure";
  const n = proposals.length;
  return {
    accounts: {
      checkedMembers: mixed ? members.slice(0, 1) : state === "nonce-refused" ? [] : members,
      found: mixed || state === "nonce-member" ? [authority] : [],
    },
    signatures: {
      proposalsScanned: incomplete ? n - 1 : n,
      hits: mixed ? [{ proposalIndex: "5", reason: "advanceNonceFirst", signature: recordID }] : [],
      coverage: {
        limit: 25, proposals: proposals.map(p => p.pdas.proposal),
        references: n, inspected: state === "nonce-missing" || state === "nonce-failure" ? n - 1 : n,
        signers: [members[0]!],
        incomplete: mixed ? ["failed"] : state === "nonce-missing" ? ["missing"] : state === "nonce-failure" ? ["unavailable"] : [],
      },
    },
  };
}
