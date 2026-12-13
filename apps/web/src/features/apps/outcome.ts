import { U64Schema } from "@opensquadron/contracts";
import type { AppResult } from "../import/request.ts";
import type { Recovery, Submission } from "../send/receipt.ts";
import { destinations } from "./compatibility.ts";
import type { Vault } from "./sites.ts";

export interface Scope {
  network: "mainnet-beta" | "devnet";
  multisig: string;
  signer: string;
  vault: Vault;
}

export type Kind = "payment" | "swap";
export type Receipts = Record<Kind, Recovery>;

interface OriginatingVault {
  multisig: string;
  signer: string;
  vaultIndex: number;
  vaultAddress: string;
  at: number;
  kind: Kind;
}

export type Outcome = OriginatingVault & (
  | { status: "submitted"; index: string }
  | { status: "pending"; receipt: Submission }
);

export const REMEMBER_MS = 15 * 60_000;

/** Only called by the current mainnet review. Do not copy site-provided fields,
 * a vault nickname, transaction bytes or any part of the grant into the hint. */
export function reviewed(scope: Scope, kind: Kind, result: AppResult, receipt: Recovery, now: number): Outcome | null {
  if (scope.network !== "mainnet-beta" || !U64Schema.safeParse(result.index).success || result.index === "0" || !Number.isSafeInteger(now)) return null;
  const common = {
    multisig: scope.multisig, signer: scope.signer,
    vaultIndex: scope.vault.index, vaultAddress: scope.vault.address, at: now, kind,
  };
  if (result.status === "submitted") return { ...common, status: result.status, index: result.index };
  if (result.status !== "pending" || receipt.kind !== "pending" || receipt.receipt.index !== result.index) return null;
  const { index, signature, lastValidBlockHeight } = receipt.receipt;
  return { ...common, status: "pending", receipt: { index, signature, lastValidBlockHeight } };
}

export function matches(outcome: Outcome, scope: Scope, receipts: Receipts, now: number) {
  if (scope.network !== "mainnet-beta" || !Number.isSafeInteger(now) || now < outcome.at || now - outcome.at >= REMEMBER_MS ||
      scope.multisig !== outcome.multisig || scope.signer !== outcome.signer ||
      scope.vault.index !== outcome.vaultIndex || scope.vault.address !== outcome.vaultAddress) return false;
  if (outcome.status === "submitted") return true;
  const live = receipts[outcome.kind];
  return live.kind === "pending" && live.receipt.signature === outcome.receipt.signature &&
    live.receipt.index === outcome.receipt.index &&
    live.receipt.lastValidBlockHeight === outcome.receipt.lastValidBlockHeight;
}

export interface FollowUp {
  state: "submitted" | "pending" | "saved" | "unavailable";
  title: string;
  detail: string;
  href: string;
  label: string;
}

/** A stored receipt has no site identity. It can only lead to the original
 * signature check. In particular, its proposed index could belong to someone else. */
export function followUps(scope: Scope, receipts: Receipts, recent: Outcome | null, now: number): FollowUp[] {
  if (scope.network !== "mainnet-beta") return [];
  const links = destinations(scope.multisig, scope.vault.index);
  const current = recent && matches(recent, scope, receipts, now) ? recent : null;
  const items: FollowUp[] = [];
  if (current?.status === "submitted") {
    items.push({
      state: "submitted", title: `${current.kind === "swap" ? "Swap" : "Payment"} proposal #${current.index} created`,
      detail: "A site expecting a signature may show an error. Check votes and execution before trying again. Creating a proposal doesn’t move funds.",
      href: `${links.proposals}/${current.index}`, label: `Open proposal #${current.index}`,
    });
  }
  for (const kind of ["payment", "swap"] as const) {
    if (receipts[kind].kind !== "pending") continue;
    const pending = current?.status === "pending" && current.kind === kind;
    const payment = kind === "payment";
    const href = payment ? links.import : links.swap;
    const item: FollowUp = {
      state: pending ? "pending" : "saved",
      title: pending ? "Proposal creation not yet confirmed" : (payment ? "Saved payment submission" : "Saved swap submission"),
      detail: pending ? "A site error doesn’t tell you if the proposal was created. Choose Check status before making another request."
        : (payment ? "This device has a record for this squadron. It may be for another member, vault or site."
          : "This wallet has a record for this squadron. It may be for another vault or site.") + " Choose Check status before trying again.",
      href: pending ? href : href.split("?")[0]!,
      label: payment ? "Check payment in Import" : "Check swap status",
    };
    if (pending) items.unshift(item);
    else items.push(item);
  }
  if (!items.length && Object.values(receipts).some(r => r.kind === "unavailable" || r.kind === "invalid")) items.push({
    state: "unavailable", title: "Some saved submissions can’t be read",
    detail: "Review proposals and wallet activity before trying again.", href: links.proposals, label: "Check Proposals",
  });
  return items;
}
