import { PublicKey } from "@solana/web3.js";
import type { accounts } from "@sqds/multisig";
import type { AccountInfo, Address, ConfigAction, ProposalView, SpendingLimitPeriod, SquadronSnapshot } from "@opensquadron/contracts";
import { decodeSquadsAccount, proposalPda, transactionPda } from "@opensquadron/squads";
import type { DecodeResult } from "../core/registry.ts";
import { describeConfigActions, isConfigRecord, recordedConfigAction } from "./actions.ts";
import type { ConfigContext } from "./actions.ts";
import { configProposalFlags } from "./flags.ts";

type ChainAction = accounts.ConfigTransaction["actions"][number];

const PERIODS: readonly SpendingLimitPeriod[] = ["oneTime", "day", "week", "month"];
const mintOf = (key: PublicKey): Address | "SOL" => (key.equals(PublicKey.default) ? "SOL" : key.toBase58());

/** Maps the program's config action enum to the contract's `ConfigAction`. */
export function configActionFromChain(action: ChainAction): ConfigAction {
  switch (action.__kind) {
    case "AddMember": {
      const mask = action.newMember.permissions.mask;
      if (mask > 7) throw new Error("Invalid member permissions");
      return { op: "addMember", newMember: { key: action.newMember.key.toBase58(), initiate: (mask & 1) !== 0, vote: (mask & 2) !== 0, execute: (mask & 4) !== 0 } };
    }
    case "RemoveMember":
      return { op: "removeMember", oldMember: action.oldMember.toBase58() };
    case "ChangeThreshold":
      return { op: "changeThreshold", newThreshold: action.newThreshold };
    case "SetTimeLock":
      return { op: "setTimeLock", newTimeLock: action.newTimeLock };
    case "AddSpendingLimit": {
      const period = PERIODS[action.period];
      if (!period) throw new Error("Invalid spending limit period");
      return {
        op: "addSpendingLimit", createKey: action.createKey.toBase58(), vaultIndex: action.vaultIndex, mint: mintOf(action.mint),
        amount: action.amount.toString(), period, members: action.members.map(key => key.toBase58()), destinations: action.destinations.map(key => key.toBase58()),
      };
    }
    case "RemoveSpendingLimit":
      return { op: "removeSpendingLimit", spendingLimit: action.spendingLimit.toBase58() };
    case "SetRentCollector":
      return { op: "setRentCollector", newRentCollector: action.newRentCollector ? action.newRentCollector.toBase58() : null };
  }
}

export type ConfigProposalInput = { creator: Address; actions: readonly ConfigAction[]; snapshot: SquadronSnapshot; context?: ConfigContext };

/** Actions with before and after, and the flags the creator's permissions raise. */
export function decodeConfigProposal(input: ConfigProposalInput): DecodeResult {
  return {
    actions: describeConfigActions(input.actions, input.snapshot, input.context),
    flags: configProposalFlags(input.creator, input.snapshot),
  };
}

export type DecodedConfigTransaction = DecodeResult & { creator: Address; index: string; configActions: ConfigAction[] };

/**
 * Decodes a ConfigTransaction account read from chain. The account must belong to the snapshot's multisig and sit at the
 * address its index derives to; anything else throws and the caller shows the proposal as unreadable.
 * Read surfaces pass the proposal checked by loadProposalContext. Signing and
 * other current-state projections retain the default behavior without a view.
 */
export function decodeConfigTransaction(
  info: AccountInfo, snapshot: SquadronSnapshot, context: ConfigContext & { proposal?: ProposalView } = {},
): DecodedConfigTransaction {
  const account = decodeSquadsAccount(info, "ConfigTransaction");
  const index = account.index.toString();
  if (account.multisig.toBase58() !== snapshot.multisig || transactionPda(snapshot.multisig, index) !== info.address) {
    throw new Error(`Config transaction PDA or multisig mismatch: ${info.address}`);
  }
  const configActions = account.actions.map(configActionFromChain);
  const creator = account.creator.toBase58();
  const view = context.proposal;
  if (view) {
    if (!view.read.match || view.kind !== "config" || view.pdas.transaction !== info.address ||
        view.pdas.proposal !== proposalPda(snapshot.multisig, index) ||
        view.index !== index || view.creator !== creator || view.multisig !== snapshot.multisig) {
      throw new Error("Config transaction differs from verified proposal");
    }
    if (isConfigRecord(view)) {
      // Current permissions cannot establish the creator's permissions at proposal time.
      const actions = configActions.map(action => recordedConfigAction(action, snapshot.multisig));
      return { creator, index, configActions, actions, flags: [] };
    }
  }
  return { ...decodeConfigProposal({ creator, actions: configActions, snapshot, context }), creator, index, configActions };
}
