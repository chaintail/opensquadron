/**
 * The exports of S15: one CSV or JSON row per executed proposal, in the order the chain executed
 * them (oldest first), so an accountant reads them top to bottom. Pure text in, pure text out.
 *
 * Columns, in this order: proposal, executed_at (UTC, ISO 8601), kind, title, counterparty, label,
 * vault, asset, amount (exact decimal), usd (exact, two places), usd_price_at (UTC), fill_signature.
 * A figure the data does not carry is an empty CSV cell and `null` in JSON.
 *
 * The execute signature is not in the data hooks (change request: `ProposalView` or an activity
 * hook should carry it), so the only signature exported is the keeper's fill.
 */
import { rawAmount } from "./actionDetails.ts";
import { isAddress } from "../../app/address.ts";
import type { ActivityRow, PaymentLine } from "./model.ts";

export const COLUMNS = [
  "proposal",
  "executed_at",
  "kind",
  "title",
  "counterparty",
  "label",
  "vault",
  "asset",
  "amount",
  "usd",
  "usd_price_at",
  "fill_signature",
] as const;

type BasicColumn = (typeof COLUMNS)[number];
export type Column = BasicColumn | "action_details";
export type ExportRecord = Record<BasicColumn, string | null> & { action_details?: string | null };

// Preserve the exact original schema when no row needs an ordered breakdown.
function columnsOf(rows: readonly ActivityRow[]): readonly Column[] {
  return rows.some(r => r.actionDetails) ? [...COLUMNS, "action_details"] : COLUMNS;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Oldest first. The screen lists newest first; the file reads like a ledger. */
function ledger(rows: readonly ActivityRow[]): ActivityRow[] {
  return [...rows].sort((a, b) => a.at - b.at || (BigInt(a.index) < BigInt(b.index) ? -1 : BigInt(a.index) > BigInt(b.index) ? 1 : 0));
}

interface Options { includeLabels?: boolean }

export function vaultNumber(index: number | null): string | null {
  return index === null ? null : "Vault " + index;
}

function annotations(row: ActivityRow, options: Options) {
  return options.includeLabels === true
    ? { label: row.label || null, vault: row.vaultLabel }
    : { label: null, vault: vaultNumber(row.vaultIndex) };
}

function counterparty(row: ActivityRow, options: Options): string | null {
  if (row.kind === "batch" || row.composite) return null;
  if (options.includeLabels === true) return row.counterparty;
  // Contacts, members and named vaults all share the same display field.
  // Derive payment destinations solely from the decoded instruction keys.
  if (row.payments?.length) {
    const keys = [...new Set(row.payments.map(line => line.to))];
    return keys.every(isAddress) ? keys.join(", ") : null;
  }
  if (row.counterpartyAddress !== undefined) return isAddress(row.counterpartyAddress) ? row.counterpartyAddress : null;
  return row.kind === "send" ? null : row.counterparty;
}

export function recordsOf(rows: readonly ActivityRow[], options: Options = {}): ExportRecord[] {
  const detailed = rows.some(r => r.actionDetails);
  return ledger(rows)
    .map((r) => ({
      proposal: r.index,
      executed_at: iso(r.at),
      kind: r.kind,
      title: r.title, // Generated solely from decoded actions and public token identities.
      counterparty: counterparty(r, options),
      ...annotations(r, options),
      asset: r.asset,
      amount: r.amount,
      // No free source serves the price at the time, so the columns stay and hold nothing.
      usd: null,
      usd_price_at: null,
      fill_signature: r.fillSignature,
      ...(detailed && { action_details: r.actionDetails ? JSON.stringify(r.actionDetails) : null }),
    }));
}

/** Text a spreadsheet would run as a formula starts with one of these; a quote in front keeps it text. */
const FORMULA = /^(?:[\t\r\n]|[\s\u200B-\u200F\uFEFF]*[=+\-@＝＋－＠])/u;
const TEXT_COLUMNS: readonly Column[] = ["title", "counterparty", "label", "vault", "asset"];

function cell(column: Column | "payment", value: string | null): string {
  if (value === null) return "";
  const safe = (column === "payment" || TEXT_COLUMNS.includes(column)) && FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Apply the same spreadsheet safeguards to every field in a scoped report. */
export function reportCell(value: string | null): string {
  return cell("payment", value);
}

/** RFC 4180: a header row, CRLF between rows, quotes doubled inside quoted cells. */
export function toCsv(rows: readonly ActivityRow[], options: Options = {}): string {
  const columns = columnsOf(rows);
  const lines = [columns.join(",")];
  for (const r of recordsOf(rows, options)) lines.push(columns.map((c) => cell(c, r[c] ?? null)).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

export const PAYMENT_COLUMNS = [
  "proposal", "payment", "executed_at", "vault", "label", "from", "to", "account_type", "asset",
  "mint", "decimals", "amount", "raw_amount",
] as const;
type PaymentRecord = { [K in (typeof PAYMENT_COLUMNS)[number]]: string | null };

function rawPayment(line: PaymentLine): string | null {
  return rawAmount(line, line.amount);
}

/** Each row is a decoded transfer, not a balance delta or a pro rata share of fees. */
export function paymentRecords(rows: readonly ActivityRow[], options: Options = {}): PaymentRecord[] {
  return ledger(rows).flatMap(r => (r.payments ?? []).map((line, i) => ({
    proposal: r.index, payment: String(i + 1), executed_at: iso(r.at), ...annotations(r, options),
    from: line.from, to: line.to, account_type: line.mint === "SOL" ? "address" : "token account",
    asset: line.asset, mint: line.mint, decimals: String(line.decimals), amount: line.amount, raw_amount: rawPayment(line),
  })));
}

export function paymentsCsv(rows: readonly ActivityRow[], options: Options = {}): string {
  const out = [PAYMENT_COLUMNS.join(",")];
  for (const p of paymentRecords(rows, options)) out.push(PAYMENT_COLUMNS.map(c => cell("payment", p[c])).join(","));
  return out.join("\r\n") + "\r\n";
}

export function paymentFileName(multisig: string): string {
  return fileName(multisig, "csv").replace("activity", "payments");
}

export function toJson(multisig: string, rows: readonly ActivityRow[], options: Options = {}): string {
  const payments = paymentRecords(rows, options);
  return `${JSON.stringify({ multisig, columns: columnsOf(rows), rows: recordsOf(rows, options), ...(payments.length && { payments }) }, null, 2)}\n`;
}

export function fileName(multisig: string, ext: "csv" | "json"): string {
  return `opensquadron-activity-${multisig.slice(0, 4)}-${multisig.slice(-4)}.${ext}`;
}
