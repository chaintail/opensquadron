/**
 * S12 Members: turns the squadron snapshot into the rows the screen shows.
 *
 * Pure functions, no React, so `node --test` runs them. Every permission shown is one the chain
 * stores (`Member.initiate`, `vote`, `execute`); nothing is inferred from the kind.
 */
import { U64Schema, type Address, type Member, type SpendingLimitView, type SquadronSnapshot } from "@opensquadron/contracts";
import { NBSP, shortKey } from "@opensquadron/ui-web";
import { verifiedToken, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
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

/** Only Vote permission counts toward approval or rejection. */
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
  if (sec >= 86_400 && sec % 86_400 === 0) return `${sec / 86_400}${NBSP}d`;
  if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600}${NBSP}h`;
  if (sec >= 120 && sec % 60 === 0) return `${sec / 60}${NBSP}min`;
  return `${sec}${NBSP}s`;
}

/**
 * Squads v4 assigns the next index on vault, config or batch creation. Execution
 * and account closure leave it unchanged. The stale boundary can never exceed it.
 */
export function transactionIndex(snapshot: Pick<SquadronSnapshot, "transactionIndex" | "staleTransactionIndex">): string | null {
  const { transactionIndex: current, staleTransactionIndex: stale } = snapshot;
  if (!U64Schema.safeParse(current).success || !U64Schema.safeParse(stale).success || BigInt(stale) > BigInt(current)) return null;
  return current;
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

/** A cap is an authorization. Never round off even a single base unit. */
export function amountText(mint: string, raw: string): string {
  const token = verifiedToken(mint);
  if (!token) return `${raw} base units of ${shortKey(mint)}`;
  const symbol = mint === WRAPPED_SOL_MINT ? "WSOL" : token.symbol;
  const base = 10n ** BigInt(token.decimals);
  const value = BigInt(raw);
  const whole = (value / base).toLocaleString("en-US");
  const min = Math.min(token.decimals, symbol === "USDC" || symbol === "USDT" ? 2 : 4);
  const fraction = (value % base).toString().padStart(token.decimals, "0").replace(/0+$/, "").padEnd(min, "0");
  return `${whole}${fraction ? "." + fraction : ""}${NBSP}${symbol}`;
}

/** Only a connected human proposer can start a change to an autonomous multisig. */
export function canPropose(s: SquadronSnapshot, key: Address | null, canSign: boolean): boolean {
  return canSign && s.configAuthority === null && s.members.some((m) => m.key === key && m.kind === "human" && m.initiate);
}

export function policy(s: SquadronSnapshot) {
  const voters = s.members.filter((m) => m.vote).length;
  const spares = voters - s.threshold;
  const executors = s.members.filter((m) => m.execute).length;
  const proposers = s.members.filter((m) => m.initiate).length;
  const review: string[] = [];
  if (s.threshold === 1) review.push("One voter can approve a proposal alone.");
  if (spares < 0) review.push("Too few voters can approve a proposal.");
  if (spares === 0) review.push("Every voter is required. Losing one voting key blocks new approvals.");
  if (executors === 0) review.push("No member can execute an approved proposal.");
  if (executors === 1) review.push("Only one member can execute approved proposals.");
  if (proposers === 0) review.push("No member can propose a transaction.");
  if (proposers === 1) review.push("Only one member can propose transactions.");
  if (s.timeLockSec === 0) review.push("No wait after approval. A member with Execute can act immediately.");
  return { voters, reject: Math.max(0, spares + 1), spares, review };
}

export interface LimitRow {
  address: Address;
  mint: Address | "SOL";
  vaultIndex: number;
  amount: string;
  period: string;
  /** Who can spend: a member's label, or the short key of a key that is not a member. */
  members: { key: Address; label: string; warning: string | null }[];
  destinations: Address[];
}

export function limitRows(snapshot: SquadronSnapshot): LimitRow[] {
  const spender = (key: Address) => {
    const m = snapshot.members.find((x) => x.key === key);
    return { key, label: m?.label?.trim() || shortKey(key), warning: !m ? "Outside this multisig" : m.kind === "agent" ? "Agent can spend" : null };
  };
  return snapshot.spendingLimits.map((l: SpendingLimitView) => ({
    address: l.address,
    vaultIndex: l.vaultIndex,
    mint: l.mint,
    amount: amountText(l.mint, l.amount),
    period: W.per[l.period],
    members: l.members.map(spender),
    destinations: l.destinations,
  }));
}
