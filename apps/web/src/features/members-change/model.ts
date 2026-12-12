/**
 * S12 change flow, pure part: turns what the person entered into config actions, adds the cleanup
 * the squadron needs (a spending limit that names a removed key is removed in the same proposal),
 * and lists what the remove-member checks show. No React, so `node --test` runs it.
 *
 * Money is never held here as a number: limit amounts stay exact strings (`amountText` of S12).
 */
import type { Address, ConfigAction, Member, ProposalView, SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";
import { shortKey } from "@opensquadron/ui-web";
import { spendingLimitPda } from "@opensquadron/squads";
import { isAddress } from "../../app/address.ts";
import { C } from "./words.ts";

export type Kind = "add" | "remove" | "threshold" | "timelock" | "rent";
export const KINDS: readonly Kind[] = ["add", "remove", "threshold", "timelock", "rent"];

export interface Draft {
  kind: Kind;
  addKey: string;
  addPropose: boolean;
  addVote: boolean;
  addExecute: boolean;
  removeKey: Address | null;
  /** null: not touched, the screen shows the current value. */
  threshold: number | null;
  timeLock: string;
  rent: "vault0" | "none" | "other";
  rentKey: string;
}

export function emptyDraft(kind: Kind = "add"): Draft {
  return { kind, addKey: "", addPropose: true, addVote: true, addExecute: true, removeKey: null, threshold: null, timeLock: "", rent: "vault0", rentKey: "" };
}

export type Built = { ok: true; actions: ConfigAction[] } | { ok: false; message: string | null };

export function voters(members: readonly Pick<Member, "vote">[]): number {
  return members.filter((m) => m.vote).length;
}

// Squads v4 validates MAX_TIME_LOCK at proposal creation and execution.
const MAX_TIME_LOCK_SEC = 90n * 86_400n;

/** The one action the draft stands for, or the plain reason it is not ready (null: nothing entered yet). */
export function buildActions(draft: Draft, snapshot: SquadronSnapshot): Built {
  switch (draft.kind) {
    case "add": {
      const key = draft.addKey.trim();
      if (key === "") return { ok: false, message: null };
      if (!isAddress(key)) return { ok: false, message: C.badAddress };
      if (snapshot.members.some((m) => m.key === key)) return { ok: false, message: C.alreadyMember };
      if (!draft.addPropose && !draft.addVote && !draft.addExecute) return { ok: false, message: C.noPermission };
      return { ok: true, actions: [{ op: "addMember", newMember: { key, initiate: draft.addPropose, vote: draft.addVote, execute: draft.addExecute } }] };
    }
    case "remove": {
      if (draft.removeKey === null) return { ok: false, message: null };
      const leaving = snapshot.members.find((m) => m.key === draft.removeKey);
      if (!leaving) return { ok: false, message: null };
      const rest = snapshot.members.filter((m) => m.key !== leaving.key);
      if (rest.length === 0) return { ok: false, message: C.lastMember };
      if (!rest.some((m) => m.initiate) || !rest.some((m) => m.vote) || !rest.some((m) => m.execute)) return { ok: false, message: C.keepRoles };
      if (snapshot.threshold > voters(rest)) return { ok: false, message: C.tooFewVoters(snapshot.threshold, voters(rest)) };
      return { ok: true, actions: [{ op: "removeMember", oldMember: leaving.key }] };
    }
    case "threshold": {
      if (draft.threshold === null) return { ok: false, message: null };
      if (draft.threshold === snapshot.threshold) return { ok: false, message: C.sameThreshold };
      if (!Number.isInteger(draft.threshold) || draft.threshold < 1 || draft.threshold > voters(snapshot.members)) return { ok: false, message: null };
      return { ok: true, actions: [{ op: "changeThreshold", newThreshold: draft.threshold }] };
    }
    case "timelock": {
      const text = draft.timeLock.trim();
      if (text === "") return { ok: false, message: null };
      if (!/^\d{1,10}$/.test(text) || BigInt(text) > MAX_TIME_LOCK_SEC) return { ok: false, message: C.badSeconds };
      const sec = Number(text);
      if (sec === snapshot.timeLockSec) return { ok: false, message: C.sameTimeLock };
      return { ok: true, actions: [{ op: "setTimeLock", newTimeLock: sec }] };
    }
    case "rent": {
      let next: Address | null;
      if (draft.rent === "none") next = null;
      else if (draft.rent === "vault0") {
        const v = snapshot.vaults.find((x) => x.index === 0);
        if (!v) return { ok: false, message: null };
        next = v.address;
      } else {
        const key = draft.rentKey.trim();
        if (key === "") return { ok: false, message: null };
        if (!isAddress(key)) return { ok: false, message: C.badAddress };
        next = key;
      }
      if (next === snapshot.rentCollector) return { ok: false, message: C.sameRent };
      return { ok: true, actions: [{ op: "setRentCollector", newRentCollector: next }] };
    }
  }
}

/** Keys the actions remove from the squadron. */
export function removedKeys(actions: readonly ConfigAction[]): Address[] {
  return actions.flatMap((a) => (a.op === "removeMember" ? [a.oldMember] : []));
}

export function limitsNaming(snapshot: Pick<SquadronSnapshot, "spendingLimits">, key: Address): SpendingLimitView[] {
  return snapshot.spendingLimits.filter((l) => l.members.includes(key));
}

/**
 * The actions as the Squads builder will carry them: the entered actions, then one
 * `removeSpendingLimit` for every limit that still names a removed key once those actions have run,
 * ordered by address. This is the rule of `createSquadsConfigBuilders` stated again here, so the
 * screen shows the same list the builder returns; if the chain holds a limit this list lacks, the
 * transaction's payload differs from what was shown and `verifyPrepared` refuses it.
 */
export function withCleanup(actions: readonly ConfigAction[], snapshot: Pick<SquadronSnapshot, "multisig" | "spendingLimits">): ConfigAction[] {
  const removed = new Set(removedKeys(actions));
  if (removed.size === 0) return [...actions];
  const remaining = new Map<Address, Address[]>(snapshot.spendingLimits.map((l) => [l.address, l.members]));
  for (const a of actions) {
    if (a.op === "addSpendingLimit") remaining.set(spendingLimitPda(snapshot.multisig, a.createKey), a.members);
    else if (a.op === "removeSpendingLimit") remaining.delete(a.spendingLimit);
  }
  const orphans = [...remaining].filter(([, members]) => members.some((k) => removed.has(k))).map(([address]) => address).sort();
  return [...actions, ...orphans.map((spendingLimit): ConfigAction => ({ op: "removeSpendingLimit", spendingLimit }))];
}

/** The limits the cleanup removes, in the order of the actions. */
export function cleanedLimits(actions: readonly ConfigAction[], snapshot: Pick<SquadronSnapshot, "spendingLimits">): SpendingLimitView[] {
  const ids = new Set(actions.flatMap((a) => (a.op === "removeSpendingLimit" ? [a.spendingLimit] : [])));
  return snapshot.spendingLimits.filter((l) => ids.has(l.address));
}

/** Membership and timing changes make every earlier proposal stale (PLAN 3.3). */
export function makesStale(actions: readonly ConfigAction[]): boolean {
  return actions.some((a) => a.op === "addMember" || a.op === "removeMember" || a.op === "changeThreshold" || a.op === "setTimeLock");
}

/** Proposals still open: active (waiting for votes) or approved (waiting to run). */
export function openCount(proposals: readonly ProposalView[]): number {
  return proposals.filter((p) => !p.stale && (p.status === "active" || p.status === "approved")).length;
}

export interface ApprovedRow {
  index: string;
  kind: ProposalView["kind"];
  approvedByKey: boolean;
}

/**
 * Approved proposals that are still waiting to run. Removing a key does not cancel them, and a vault
 * proposal that is already approved can still run after the removal; those that carry the leaving
 * key's approval come first, then by index. A config proposal does not survive a membership change
 * (the builder refuses a stale config execute), so it is not listed.
 */
export function approvedStaying(proposals: readonly ProposalView[], key: Address): ApprovedRow[] {
  return proposals
    .filter((p) => p.status === "approved" && p.kind !== "config")
    .map((p): ApprovedRow => ({ index: p.index, kind: p.kind, approvedByKey: p.approved.includes(key) }))
    .sort((a, b) => Number(b.approvedByKey) - Number(a.approvedByKey) || Number(BigInt(a.index) - BigInt(b.index)));
}

/** A member's label, or the short key. */
export function labeller(labels: ReadonlyMap<Address, string>): (key: Address) => string {
  return (key) => labels.get(key)?.trim() || shortKey(key);
}

const KEY = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

/** Decoded before and after lines carry full keys; the screen shows names and short keys, the full text stays in `title`. */
export function shorten(text: string, nameOf: (key: Address) => string): string {
  return text.replace(KEY, (m) => (isAddress(m) ? nameOf(m) : m));
}

export const TIME_LOCK_PRESETS: readonly number[] = [0, 60, 600, 3600, 86400];
