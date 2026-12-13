import { U64Schema } from "@opensquadron/contracts";
import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { assetName } from "../../data/market/prices.ts";
import { actionHeading, actionAssets, chainLocked, proposalDescription, executionBlock, hasUnknownInstruction, hasVoted, isWatchOnly, kindWord, needsYou, rawInstructions, stripAmount, unlocked } from "./model.ts";
import type { Tab, Viewer } from "./model.ts";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const KINDS = ["Send", "Swap", "Hedge", "Close", "Settings change", "Batch", "Multiple", "Unknown"] as const;
const STAGES = {
  vote: "My vote", ready: "Ready", waiting: "Waiting", voted: "I voted",
  blocked: "Blocked", draft: "Draft", executed: "Executed", cancelled: "Cancelled", rejected: "Rejected",
};
type Stage = keyof typeof STAGES;
export type Filters = { stage: Stage | "all"; kind: string; vault: string };
export const CLEAR: Filters = { stage: "all", kind: "all", vault: "all" };

export function stageOptions(tab: Tab, watch: boolean) {
  const stages: Stage[] = tab === "history" ? ["executed", "cancelled", "rejected"]
    : tab === "active" ? ["vote", "ready", "waiting", "voted", "blocked", "draft"] : [];
  return stages.filter(k => !watch || (k !== "vote" && k !== "voted")).map(value => ({ value, label: STAGES[value] }));
}

export function readFilters(params: URLSearchParams, tab: Tab, watch: boolean): Filters {
  if (tab === "needs") return CLEAR;
  const vault = params.get("vault") ?? "";
  return {
    stage: stageOptions(tab, watch).find(o => o.value === params.get("stage"))?.value ?? "all",
    kind: KINDS.find(k => k === params.get("kind")) ?? "all",
    vault: /^(0|[1-9]\d{0,2})$/.test(vault) && Number(vault) <= 255 ? vault : "all",
  };
}

/** Only the public, allowlisted selectors survive a deep link. Search never enters the URL. */
export function filteredHref(href: string, filters: Filters) {
  const [path, existing] = href.split("?");
  const query = new URLSearchParams(existing);
  for (const key of ["stage", "kind", "vault"] as const) {
    if (filters[key] !== "all") query.set(key, filters[key]);
  }
  return query.size ? `${path}?${query}` : href;
}

export function matchesFilters(p: ProposalView, snapshot: SquadronSnapshot, viewer: Viewer, now: number, f: Filters): boolean {
  if (f.vault !== "all" && String(p.vaultIndex) !== f.vault) return false;
  if (f.kind !== "all" && kindWord(p) !== f.kind) return false;
  const blocked = p.status === "approved" ? Boolean(executionBlock(p, snapshot))
    : p.status === "draft" ? p.stale
    : p.status === "active" && (p.stale || !p.read.match || hasUnknownInstruction(p) || p.kind === "batch");
  switch (f.stage) {
    case "all": return true;
    case "vote": return p.status === "active" && needsYou(p, snapshot, viewer, now);
    case "voted": return !isWatchOnly(viewer) && viewer.key !== null && (hasVoted(p, viewer.key) || p.cancelled.includes(viewer.key));
    case "blocked": return blocked;
    case "ready": return !blocked && !chainLocked(p) && unlocked(p, now);
    case "waiting": return !blocked && (p.status === "active" || (p.status === "approved" && (chainLocked(p) || !unlocked(p, now))));
    default: return p.status === f.stage;
  }
}

function normalize(text: string) {
  return text.toLocaleLowerCase().replace(/\s+/g, " ").replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1");
}

/** Only a whole, positive, canonical u64 can become a detail route. */
export function proposalNumber(text: string): string | undefined {
  const digits = /^(?:(?:proposal +)?#)?([1-9]\d{0,19})$/i.exec(text.trim())?.[1];
  return digits && U64Schema.safeParse(digits).success ? digits : undefined;
}

/** Match Base58 keys exactly. Never use case-insensitive display text to identify an account.
 * The decoded amounts are decimal strings, including values beyond Number precision. */
export function matchesSearch(p: ProposalView, snapshot: SquadronSnapshot, search: string, exact: string | null = proposalNumber(search) ?? null): boolean {
  const q = search.trim();
  if (!q) return true;
  if (exact === p.index) return true;
  if (q.startsWith("#")) return false;
  const vault = snapshot.vaults.find(v => v.index === p.vaultIndex);
  const keys = new Set([p.multisig, p.creator, p.pdas.proposal, p.pdas.transaction, ...p.approved, ...p.rejected, ...p.cancelled]);
  if (vault) keys.add(vault.address);
  const text = [actionHeading(p), kindWord(p), p.kind, p.status, p.memo, vault?.name, stripAmount(p)];
  const include = (value: unknown) => {
    if (typeof value === "string") {
      if (ADDRESS.test(value)) keys.add(value);
      else text.push(value);
    } else if (value !== null && typeof value === "object") {
      for (const [name, nested] of Object.entries(value)) {
        if (name !== "dataHex" && name !== "symbol") include(nested);
      }
    }
  };
  for (const action of p.actions) {
    include(action);
    text.push(proposalDescription(action).title, ...actionAssets(action).map(assetName));
  }
  if (ADDRESS.test(q)) {
    if (keys.has(q)) return true;
    // Instructions held by lookup table are searchable by table as well as decoded keys.
    return (rawInstructions(p.innerMessageB64) ?? []).some(ix => [ix.programId, ...ix.keys]
      .some(k => ("pubkey" in k ? k.pubkey : k.table) === q));
  }
  for (const member of snapshot.members) if (keys.has(member.key)) text.push(member.label ?? undefined);
  const haystack = normalize(text.join(" "));
  return normalize(q).split(" ").every(part => haystack.includes(part));
}
