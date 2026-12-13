/** A private, dated account observation. Nothing here is a simulation or an input to signing. */
import type { AssetRef, DecodedAction, ProposalView, RiskFlag, VerifiedRead } from "@opensquadron/contracts";
import { DecodedActionSchema, ProposalStatusSchema, RiskFlagSchema, U64Schema } from "@opensquadron/contracts";
import { compare, fromRaw, toRaw } from "@opensquadron/risk";
import { proposalPda, transactionPda, vaultPda } from "@opensquadron/txcheck";
import { isAddress } from "../../app/address.ts";
import type { Network } from "../../app/settings.ts";
import { GENESIS_HASH } from "../../app/cluster.ts";
import { BATCH_WINDOW, batchVersion, type BatchReview } from "../../data/api/batch.ts";
import { verifiedSymbol } from "../../data/live/tokens.ts";
import { assetName } from "../../data/market/prices.ts";
import { consistentProgress, firstInGroup, outstanding } from "./batch.ts";
import { detailHref, rawInstructions, type RawKey } from "./model.ts";

export type BatchRecord = { checkedAt: number; text: string; filename: string };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("The batch record could not be verified.");
}

/** Forward movement of a slot alone may preserve a dated preview. A new lookup, item,
 * interpretation, endpoint or counter requires showing the new page to the reviewer. */
export function sameWindow(before: BatchReview, after: BatchReview): boolean {
  const projection = (page: BatchReview) => JSON.stringify([
    page.first, page.size, page.executed, page.vaultIndex, page.items, page.read.endpoints,
    page.read.accounts.map(a => [a.address, a.dataHash]),
  ]);
  return before.read.match && after.read.match && projection(before) === projection(after) &&
    after.read.accounts.every((a, i) => Number.isSafeInteger(a.slot) && a.slot >= before.read.accounts[i]!.slot);
}

function receipt(read: VerifiedRead, address: string) {
  const accounts = read.accounts.filter(a => a.address === address);
  const account = accounts[0];
  check(accounts.length === 1 && account && isAddress(address) && /^[0-9a-f]{64}$/.test(account.dataHash) &&
    Number.isSafeInteger(account.slot) && account.slot > 0);
  return `${address} · slot ${account.slot} · ${account.dataHash}`;
}

function amount(value: string, asset: AssetRef): string {
  const units = toRaw(value, asset.decimals, "towardZero");
  check(compare(fromRaw(units, asset.decimals), value) === 0);
  if (asset.mint === "SOL") {
    check(asset.decimals === 9);
    return `${value} SOL (${units} lamports)`;
  }
  const symbol = verifiedSymbol(asset.mint, asset.decimals) ? assetName(asset) : "unverified token";
  return `${value} ${symbol} (${units} raw, ${asset.decimals} decimals) · mint ${asset.mint}`;
}

/** Whitelist chain facts. Never serialize a supplied ticker, URL, private note, memo,
 * service error, member name or arbitrary evidence field into a readable document. */
function action(input: DecodedAction): string {
  const a = DecodedActionSchema.parse(input);
  switch (a.kind) {
    case "transfer":
      return `Transfer instruction · ${amount(a.amount, a.asset)}\n   ${a.asset.mint === "SOL" ? "Accounts" : "Token accounts"} · ${a.from} → ${a.to}`;
    case "swap":
      return `Swap instruction · sell ${amount(a.sellAmount, a.sell)}\n   Minimum output ${amount(a.minBuyAmount, a.buy)}`;
    case "perp.open":
    case "perp.close":
      return [
        `${a.kind === "perp.open" ? "Open position" : "Close position"} · ${a.venue} · ${/^[A-Z0-9-]{1,32}$/.test(a.market) ? a.market : "market label omitted"} · ${a.side} · ${a.account}`,
        a.sizeBase && `Position size ${a.sizeBase} base units`,
        a.sizeUsd && `Position size ${a.sizeUsd} USD`,
        a.collateral && `Collateral ${amount(a.collateral.amount, a.collateral.asset)}`,
        `Limit price ${a.limitPrice} · settlement ${a.settle}`,
        a.counterparty && `Counterparty ${a.counterparty.account} · ${a.counterparty.side}`,
      ].filter(Boolean).join("\n   ");
    case "perp.collateral":
      return `Collateral ${a.direction} · ${a.venue} · ${amount(a.amount, a.asset)} · ${a.account}`;
    case "perp.account":
      return `Account ${a.op} · ${a.venue} · ${a.account}` + (a.rentRecipient ? " · rent to " + a.rentRecipient : "");
    case "system.takeover":
    case "token.authority":
      return `${a.kind === "token.authority" ? "Token authority" : "System account"} · ${a.op} · ${a.account}` + (a.to ? " → " + a.to : "");
    case "config": return `Configuration · ${a.op} · check the original instructions for terms`;
    case "memo": return "Memo · contents omitted";
    case "unknown": return `Unknown instruction · program ${a.programId} · effect unknown`;
    case "compute.budget": return "Compute budget · see raw instruction for terms";
    case "token.account.create": return "Create token account · see raw instruction for terms";
    case "account.create": return "Create account · see raw instruction for terms";
  }
}

function warnings(flags: RiskFlag[]) {
  return flags.map(flag => {
    const { code, severity, enforcement } = RiskFlagSchema.parse(flag);
    return `Flag · ${severity} · ${code} · ${enforcement}`;
  });
}

function progress(proposal: ProposalView, page: BatchReview): string {
  const remaining = page.size - page.executed;
  const next = outstanding(proposal, page);
  if (!remaining) return "Every item executed.";
  if (proposal.status === "cancelled") return "Cancellation stopped later items. Earlier executions still stand.";
  if (proposal.status === "rejected") return "Rejection stopped this batch.";
  if (next === null) return "A governance change prevents this batch from proceeding.";
  if (proposal.status === "approved") return `Item ${next} is next in order. A cancellation vote alone may not stop it.`;
  return "Items cannot execute without approval.";
}

/** The reader checks current providers, genesis and equality to the on-screen group.
 * This projection binds the summary to the paired parent, item and lookup receipts. */
export function recordText(p: ProposalView, page: BatchReview, network: Network, checkedAt: number): BatchRecord {
  const { first, items, executed, size, vaultIndex } = page;
  const last = first + items.length - 1;
  const version = batchVersion(p);
  check(version && version === batchVersion({ ...p, read: page.read }) &&
    p.read.endpoints.every((e, i) => e === page.read.endpoints[i]) && consistentProgress(p.status, page) &&
    p.vaultIndex === vaultIndex && first >= 1 && first <= size && firstInGroup(first) === first &&
    items.length === Math.min(BATCH_WINDOW, size - first + 1) && items.every((item, i) => item.ordinal === first + i));
  const index = BigInt(U64Schema.parse(p.index));
  check(index > 0n && p.pdas.proposal === proposalPda(p.multisig, index) &&
    p.pdas.transaction === transactionPda(p.multisig, index));
  const status = ProposalStatusSchema.parse(p.status);
  const range = (a: number, b: number) => a === b ? String(a) : a + "–" + b;
  const unchecked = [first > 1 && range(1, first - 1), last < size && range(last + 1, size)].filter(Boolean);
  const next = outstanding(p, page);
  const title = `Batch #${p.index} · private local record`;
  const cluster = network === "devnet" ? "Devnet" : "Mainnet";
  const lines = [
    title,
    `Checked items ${range(first, last)} of ${size}` + (unchecked.length ? " only." : "."),
    ...(unchecked.length ? [`Instructions outside this check · ${unchecked.join(" and ")}`] : []),
    `Observed ${new Date(checkedAt).toISOString()} by this device`,
    `Status · ${status}` + (p.stale ? " · governance changed since proposal" : ""),
    `Execution counter · ${executed} of ${size} executed · ${size - executed} unexecuted`,
    progress(p, page),
    `Recorded votes · Approved ${p.approved.length} · Rejected ${p.rejected.length} · Voted to cancel ${p.cancelled.length}`,
    "Current voting eligibility can differ. Recheck before voting.",
    "The counter records ordered execution. It cannot establish how much anyone received.",
    "This file is an editable local observation. It provides no signature, simulation or authorization.",
    ...warnings(p.flags),
    "",
    `${cluster} · two providers matched genesis and account data`,
    "Genesis " + GENESIS_HASH[network],
    "Squadron " + p.multisig,
    `Vault ${vaultIndex} · ${vaultPda(p.multisig, vaultIndex)}`,
    "Reopen on " + cluster + " · " + detailHref(p.multisig, p.index),
    "Refresh batch and check item " + first + (next && next !== first ? " and item " + next : "") + ".",
  ];
  const tables = new Set<string>();
  const key = (k: RawKey) => {
    if ("table" in k) tables.add(k.table);
    const id = "pubkey" in k ? k.pubkey : `lookup ${k.table} entry ${k.entry}`;
    return id + (k.isSigner ? " · signer" : "") + (k.isWritable ? " · writable" : " · read only");
  };
  const raw: string[] = [];
  for (const item of items) {
    const state = item.ordinal <= executed ? "Executed" :
      status === "approved" && item.ordinal === next ? "Next in order" : "Not executed";
    lines.push("", `Item ${item.ordinal} · ${state}`, ...warnings(item.flags));
    if (!item.actions.length) lines.push("No decoded actions. Effects unknown.");
    item.actions.forEach((a, i) => lines.push(`${i + 1}. ${action(a)}`));
    const instructions = rawInstructions(item.innerMessageB64);
    raw.push("", `Item ${item.ordinal} · ${receipt(page.read, item.address)}`);
    if (!instructions?.length) raw.push("Raw instructions unavailable.");
    instructions?.forEach((ix, i) => {
      raw.push(`Instruction ${i + 1} · program ${key(ix.programId)}`);
      ix.keys.forEach((k, j) => raw.push(`  ${j} · ${key(k)}`));
      raw.push(item.actions[i]?.kind === "memo" ? "  Memo data omitted" : "  Data hex · " + (ix.dataHex || "(empty)"));
    });
  }
  lines.push(
    "", "Account evidence and stored instructions",
    "Each account includes the reported slot and SHA-256 of its existence byte and data.",
    "Squadron · " + receipt(page.read, p.multisig),
    "Proposal · " + receipt(page.read, p.pdas.proposal),
    "Batch · " + receipt(page.read, p.pdas.transaction),
    ...Array.from(tables, address => "Lookup table · " + receipt(page.read, address)),
    ...raw, "",
  );
  return {
    checkedAt, text: lines.join("\n"),
    filename: `batch-${network}-${p.index}-items-${first}-${last}.txt`,
  };
}
