/**
 * S12 Members: turns the squadron snapshot into the rows the screen shows.
 *
 * Pure functions, no React, so `node --test` runs them. Every permission shown is one the chain
 * stores (`Member.initiate`, `vote`, `execute`); nothing is inferred from the kind.
 */
import type { Address, Member, SpendingLimitView, SquadronSnapshot } from "@opensquadron/contracts";
import { NBSP, shortKey, tokenFromRaw } from "@opensquadron/ui-web";
import { W } from "./words.ts";

export type PermissionId = "propose" | "vote" | "execute";

export interface Chip {
  id: PermissionId;
  word: string;
  on: boolean;
}

export interface MemberRow {
  key: Address;
  label: string;
  labelled: boolean;
  initials: string;
  kind: Member["kind"];
  you: boolean;
  chips: Chip[];
  /** True only when the chain stores Propose and nothing else, so the line is a true statement. */
  agentLine: boolean;
}

export function initialsOf(label: string | undefined, key: Address): string {
  const words = (label ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return key.slice(0, 2).toUpperCase();
  if (words.length === 1) return Array.from(words[0]!).slice(0, 2).join("").toUpperCase();
  return Array.from(words[0]!)[0]!.toUpperCase() + Array.from(words[1]!)[0]!.toUpperCase();
}

export function memberRows(snapshot: SquadronSnapshot, viewerKey: string | null): MemberRow[] {
  return snapshot.members.map((m) => {
    const label = m.label?.trim();
    return {
      key: m.key,
      label: label || W.unlabelled,
      labelled: Boolean(label),
      initials: initialsOf(label, m.key),
      kind: m.kind,
      you: viewerKey !== null && viewerKey === m.key,
      chips: [
        { id: "propose", word: W.propose, on: m.initiate },
        { id: "vote", word: W.vote, on: m.vote },
        { id: "execute", word: W.execute, on: m.execute },
      ],
      agentLine: m.kind === "agent" && m.initiate && !m.vote && !m.execute,
    };
  });
}

export interface VicEntry {
  key: Address;
  label: string;
  you: boolean;
}

/** Voting members for Garnet's formation at the top of the Squadron screen. */
export function vicMembers(snapshot: SquadronSnapshot, viewerKey: string | null): VicEntry[] {
  return snapshot.members
    .filter((m) => m.vote)
    .map((m) => {
      const label = m.label?.trim();
      const you = viewerKey !== null && viewerKey === m.key;
      return { key: m.key, label: you ? W.you : (label || shortKey(m.key)), you };
    });
}

/** Caption under the formation's threshold count when a time lock is set. */
export function vicCaption(timeLockSec: number): string | undefined {
  return timeLockSec > 0 ? W.afterApproval(timeLockText(timeLockSec)) : undefined;
}

/** "60 s", "10 min", "2 h": the same units as an age elsewhere in the app. */
export function timeLockText(sec: number): string {
  if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600}${NBSP}h`;
  if (sec >= 120 && sec % 60 === 0) return `${sec / 60}${NBSP}min`;
  return `${sec}${NBSP}s`;
}

export type SettingId = "threshold" | "timelock" | "config-authority" | "rent-collector";

export interface Setting {
  id: SettingId;
  label: string;
  value: string;
  /** A key the value stands for, shown with copy. */
  key?: Address;
  /** A review line under the value. */
  review?: string;
}

/** The squadron's own name for an address that is one of its vaults. */
export function vaultName(snapshot: SquadronSnapshot, address: Address): string | null {
  const v = snapshot.vaults.find((x) => x.address === address);
  return v ? W.vault(v.index) : null;
}

export function settings(snapshot: SquadronSnapshot): Setting[] {
  const voters = snapshot.members.filter((m) => m.vote).length;
  const authority = snapshot.configAuthority;
  const collector = snapshot.rentCollector;
  return [
    { id: "threshold", label: W.threshold, value: `${snapshot.threshold}${NBSP}of${NBSP}${voters}` },
    { id: "timelock", label: W.timeLock, value: timeLockText(snapshot.timeLockSec) },
    authority === null
      ? { id: "config-authority", label: W.configAuthority, value: W.noAuthority }
      : { id: "config-authority", label: W.configAuthority, value: shortKey(authority), key: authority, review: W.authorityReview },
    collector === null
      ? { id: "rent-collector", label: W.rentCollector, value: W.none }
      : { id: "rent-collector", label: W.rentCollector, value: vaultName(snapshot, collector) ?? shortKey(collector), key: vaultName(snapshot, collector) ? undefined : collector },
  ];
}

/**
 * Mints a limit can name, with their decimals. A mint outside this table shows its raw amount and
 * short key: nothing is guessed. A token metadata read would replace the table (change request).
 */
const MINTS: Record<string, { symbol: string; decimals: number }> = {
  SOL: { symbol: "SOL", decimals: 9 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", decimals: 6 },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", decimals: 6 },
};

export function amountText(mint: string, raw: string): string {
  const t = MINTS[mint];
  if (t) return tokenFromRaw(raw, t.decimals, t.symbol, "halfEven");
  return `${raw}${NBSP}${shortKey(mint)}`;
}

export interface LimitRow {
  address: Address;
  amount: string;
  period: string;
  /** Who can spend: a member's label, or the short key of a key that is not a member. */
  members: { key: Address; label: string }[];
  destinations: Address[];
}

export function limitRows(snapshot: SquadronSnapshot): LimitRow[] {
  const label = (key: Address) => {
    const m = snapshot.members.find((x) => x.key === key);
    return m?.label?.trim() || shortKey(key);
  };
  return snapshot.spendingLimits.map((l: SpendingLimitView) => ({
    address: l.address,
    amount: amountText(l.mint, l.amount),
    period: W.per[l.period],
    members: l.members.map((key) => ({ key, label: label(key) })),
    destinations: l.destinations,
  }));
}
