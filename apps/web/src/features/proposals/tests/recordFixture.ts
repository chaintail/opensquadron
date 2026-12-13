/** Isolated read-only presentations for a creator who is now an Initiate-only key. */
import { PublicKey } from "@solana/web3.js";
import { accounts } from "@sqds/multisig";
import type { ProposalView } from "@opensquadron/contracts";
import { decodeConfigTransaction } from "@opensquadron/decode";
import { proposalPda, SQUADS_PROGRAM_ID, transactionPda } from "@opensquadron/squads";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { FORMER_MEMBER, KEYS } from "./support.ts";

export function configRecords(data: FixtureData): FixtureData {
  const { snapshot } = data;
  const { multisig, slot } = snapshot;
  const creator = snapshot.members.find(member => member.kind === "agent")!.key;
  const template = data.proposals.find(p => p.kind === "config")!;
  function change(i: number, status: ProposalView["status"], stale = false): ProposalView {
    const index = String(i);
    const pdas = { transaction: transactionPda(multisig, index), proposal: proposalPda(multisig, index) };
    const proposal: ProposalView = {
      ...structuredClone(template), pdas, index, status, stale, creator,
      approved: status === "active" || status === "rejected" ? [] : [FORMER_MEMBER, KEYS.treasurer],
      rejected: status === "rejected" ? [FORMER_MEMBER, KEYS.treasurer] : [],
      cancelled: status === "cancelled" ? [KEYS.treasurer, KEYS.controller] : [],
    };
    delete proposal.executeCheck;
    const [bytes] = accounts.ConfigTransaction.fromArgs({
      creator: new PublicKey(creator), multisig: new PublicKey(multisig), index: i, bump: 255,
      actions: [
        { __kind: "RemoveMember", oldMember: new PublicKey(FORMER_MEMBER) },
        { __kind: "ChangeThreshold", newThreshold: 1 },
        { __kind: "SetTimeLock", newTimeLock: 65 },
      ],
    }).serialize();
    const { actions, flags } = decodeConfigTransaction({
      address: pdas.transaction, owner: SQUADS_PROGRAM_ID, lamports: "1", executable: false, slot,
      dataB64: bytes.toString("base64"),
    }, snapshot, { proposal });
    return { ...proposal, actions, flags };
  }
  data.proposals = [
    change(6, "active"), change(5, "active", true), change(4, "approved", true),
    change(3, "cancelled"), change(2, "rejected"), change(1, "executed", true),
  ];
  return data;
}
