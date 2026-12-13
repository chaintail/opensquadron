import type { Address, AssetRef, ConfigAction, DecodedAction, Member, ProposalView, SpendingLimitPeriod, SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";
import { spendingLimitPda } from "@opensquadron/squads";
import { rawAmount } from "../core/registry.ts";

export type ConfigDecoded = Extract<DecodedAction, { kind: "config" }>;
export type ConfigContext = {
  /** Mint metadata from the caller's verified reads. Without it amounts are shown in raw units. */
  assets?: ReadonlyMap<Address, AssetRef>;
};

type State = {
  members: Member[];
  threshold: number;
  timeLockSec: number;
  rentCollector: Address | null;
  spendingLimits: SpendingLimitView[];
};

const PERIODS: Record<SpendingLimitPeriod, string> = { oneTime: "once", day: "per day", week: "per week", month: "per month" };

const voters = (members: readonly Member[]): number => members.filter(member => member.vote).length;
const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
const members = (count: number): string => plural(count, "member");

export function permissionWords(permissions: Pick<Member, "initiate" | "vote" | "execute">): string {
  const names = [permissions.initiate && "Initiate", permissions.vote && "Vote", permissions.execute && "Execute"].filter(Boolean) as string[];
  if (names.length === 0) return "no permissions";
  if (names.length === 3) return "all permissions";
  if (names.length === 1) return `${names[0]} only`;
  return names.join(" and ");
}

export function durationWords(seconds: number): string {
  if (seconds === 0) return "no wait";
  const parts: string[] = [];
  let rest = seconds;
  for (const [size, name] of [[86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]] as const) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0) parts.push(plural(count, name));
  }
  return parts.join(" ");
}

function amountWords(raw: string, mint: Address | "SOL", context: ConfigContext): string {
  const asset: AssetRef | undefined = mint === "SOL" ? { mint, symbol: "SOL", decimals: 9 } : context.assets?.get(mint);
  if (!asset) return `${raw} raw units of ${mint}`;
  return `${rawAmount(BigInt(raw), asset.decimals)} ${asset.symbol ?? asset.mint}`;
}

function limitWords(limit: Pick<SpendingLimitView, "vaultIndex" | "mint" | "amount" | "period" | "members" | "destinations">, context: ConfigContext): string {
  const who = limit.members.length === 0 ? "no members" : plural(limit.members.length, "member");
  const where = limit.destinations.length === 0 ? "any destination" : plural(limit.destinations.length, "destination");
  return `${amountWords(limit.amount, limit.mint, context)} ${PERIODS[limit.period]} from vault ${limit.vaultIndex} for ${who} (${limit.members.join(", ")}) to ${where}${limit.destinations.length ? ` (${limit.destinations.join(", ")})` : ""}`;
}

function thresholdWords(threshold: number, memberList: readonly Member[]): string {
  return `${plural(threshold, "approval")} of ${plural(voters(memberList), "voter")}`;
}

/** Only changes which can still take effect have a meaningful projection against today's settings. */
export function isConfigRecord(view: Pick<ProposalView, "kind" | "status" | "stale">): boolean {
  return view.kind === "config" &&
    (view.stale || view.status === "executed" || view.status === "rejected" || view.status === "cancelled");
}

const RECORDED_PERIODS: Record<SpendingLimitPeriod, string> = {
  oneTime: "once", day: "per day (24 hours)", week: "per week (7 days)", month: "every 30 days",
};

/** Only the requested operands survive in a ConfigTransaction. In the contract's
 * two text fields, an empty baseline means there is a single recorded term,
 * never a comparison. Neither current mint labels nor membership are evidence. */
export function recordedConfigAction(action: ConfigAction, multisig: Address): ConfigDecoded {
  const record = (after: string): ConfigDecoded => ({ kind: "config", op: action.op, before: "", after });
  switch (action.op) {
    case "addMember":
      return record(`${action.newMember.key} with ${permissionWords(action.newMember)}`);
    case "removeMember":
      return record(action.oldMember);
    case "changeThreshold":
      return record(plural(action.newThreshold, "approval"));
    case "setTimeLock":
      return record(durationWords(action.newTimeLock));
    case "setRentCollector":
      return record(action.newRentCollector ?? "No designated rent collector");
    case "removeSpendingLimit":
      return record(action.spendingLimit);
    case "addSpendingLimit": {
      const address = spendingLimitPda(multisig, action.createKey);
      const amount = amountWords(action.amount, action.mint, {});
      const spenders = action.members.length ? `Spenders · ${action.members.join(", ")}` : "No spenders listed";
      const recipients = action.destinations.length ? `Recipients · ${action.destinations.join(", ")}` : "Any recipient";
      return record([
        `${amount} ${RECORDED_PERIODS[action.period]} from vault ${action.vaultIndex}`,
        spenders, recipients, `Limit account · ${address}`, `Creation key · ${action.createKey}`,
      ].join("\n"));
    }
  }
}

function startState(snapshot: SquadronSnapshot): State {
  return {
    members: snapshot.members.map(member => ({ ...member })),
    threshold: snapshot.threshold,
    timeLockSec: snapshot.timeLockSec,
    rentCollector: snapshot.rentCollector,
    spendingLimits: snapshot.spendingLimits.map(limit => ({ ...limit })),
  };
}

function step(action: ConfigAction, state: State, context: ConfigContext): ConfigDecoded {
  const done = (before: string, after: string): ConfigDecoded => ({ kind: "config", op: action.op, before, after });
  switch (action.op) {
    case "addMember": {
      const before = members(state.members.length);
      const next = action.newMember;
      if (state.members.some(member => member.key === next.key)) return done(before, `No change: ${next.key} is already a member and the action fails`);
      state.members.push({ key: next.key, initiate: next.initiate, vote: next.vote, execute: next.execute, kind: "human" });
      return done(before, `${members(state.members.length)}; ${next.key} with ${permissionWords(next)}`);
    }
    case "removeMember": {
      const old = state.members.find(member => member.key === action.oldMember);
      const before = `${members(state.members.length)}${old ? `; ${old.key} has ${permissionWords(old)}` : ""}`;
      if (!old) return done(before, `No change: ${action.oldMember} is not a member and the action fails`);
      state.members = state.members.filter(member => member.key !== old.key);
      const notes = [members(state.members.length)];
      const naming = state.spendingLimits.filter(limit => limit.members.includes(old.key)).length;
      if (naming > 0) notes.push(`${plural(naming, "spending limit")} still ${naming === 1 ? "names" : "name"} this key`);
      if (state.threshold > voters(state.members)) notes.push(`${plural(state.threshold, "approval")} are needed but only ${plural(voters(state.members), "voter")} would remain, so the action fails`);
      return done(before, notes.join("; "));
    }
    case "changeThreshold": {
      const before = thresholdWords(state.threshold, state.members);
      const count = voters(state.members);
      const fails = action.newThreshold < 1 || action.newThreshold > count;
      state.threshold = action.newThreshold;
      return done(before, `${thresholdWords(action.newThreshold, state.members)}${fails ? "; the number must be between 1 and the number of voters, so the action fails" : ""}`);
    }
    case "setTimeLock": {
      const before = durationWords(state.timeLockSec);
      state.timeLockSec = action.newTimeLock;
      return done(before, durationWords(action.newTimeLock));
    }
    case "setRentCollector": {
      const before = state.rentCollector ?? "none; returned rent goes to the proposal's creator";
      state.rentCollector = action.newRentCollector;
      return done(before, action.newRentCollector ?? "none; returned rent goes to the proposal's creator");
    }
    case "addSpendingLimit": {
      const before = plural(state.spendingLimits.length, "spending limit");
      state.spendingLimits.push({
        address: `new:${action.createKey}`, vaultIndex: action.vaultIndex, mint: action.mint, amount: action.amount,
        remaining: action.amount, period: action.period, members: [...action.members], destinations: [...action.destinations],
      });
      return done(before, `${plural(state.spendingLimits.length, "spending limit")}; new: ${limitWords(action, context)}`);
    }
    case "removeSpendingLimit": {
      const found = state.spendingLimits.find(limit => limit.address === action.spendingLimit);
      const before = plural(state.spendingLimits.length, "spending limit");
      if (!found) return done(before, `No change: ${action.spendingLimit} is not a spending limit of this squadron and the action fails`);
      state.spendingLimits = state.spendingLimits.filter(limit => limit !== found);
      return done(`${before}; ${limitWords(found, context)} (${found.address})`, `${plural(state.spendingLimits.length, "spending limit")}; ${found.address} removed`);
    }
  }
}

/**
 * One `config` action per input action, in order. Squads runs the actions of a config proposal one after the other,
 * so each `before` is the state left by the actions ahead of it.
 */
export function describeConfigActions(actions: readonly ConfigAction[], snapshot: SquadronSnapshot, context: ConfigContext = {}): ConfigDecoded[] {
  const state = startState(snapshot);
  return actions.map(action => step(action, state, context));
}
