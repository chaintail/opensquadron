import { ProposalViewSchema, type ProposalView, type SquadronSnapshot } from "@opensquadron/contracts";
import { checkEndpointPair } from "@opensquadron/solana";
import { proposalPda, transactionPda } from "@opensquadron/squads";
import type { Network } from "../../app/settings.ts";
import { isAddress } from "../../app/address.ts";
import { paymentRecords, reportCell, vaultNumber } from "./export.ts";
import { freshLedger } from "./ledger.ts";
import { activityRows, kindOf, type ActivityRow } from "./model.ts";

export const RANGE_LIMIT = 500n;
const MAX_INDEX = 0xffff_ffff_ffff_ffffn;

export type Bounds = { from: string; to: string };
export type RangeInput = Bounds & { highest: string; multisig: string };
export type RangeTimes = { groupAt: number; startedAt: number; checkedAt: number };
type Navigation = "earlier" | "later" | "newest";

function index(value: string): boolean {
  return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= MAX_INDEX;
}

export function rangeProblem({ from, to, highest, multisig }: RangeInput): string | null {
  if (!isAddress(multisig) || !index(highest)) return "Refresh the squadron to check the latest proposal number.";
  if (!index(from) || !index(to)) return "Enter whole proposal numbers starting at 1, without spaces or leading zeros.";
  if (BigInt(from) > BigInt(to)) return "The first number must be at or below the last.";
  if (BigInt(to) > BigInt(highest)) return `The latest proposal number is ${highest}.`;
  if (BigInt(to) - BigInt(from) >= RANGE_LIMIT) return "Use up to 500 proposal numbers, counting both ends.";
  return null;
}

export function newestBounds(highest: string): Bounds {
  if (!index(highest)) return { from: "", to: "" };
  const last = BigInt(highest);
  return { from: last < RANGE_LIMIT ? "1" : String(last - RANGE_LIMIT + 1n), to: highest };
}

export function moveRange(input: RangeInput, direction: Navigation): Bounds | null {
  if (direction === "newest") return newestBounds(input.highest);
  if (rangeProblem(input)) return null;
  const first = BigInt(input.from);
  const last = BigInt(input.to);
  const length = last - first + 1n;
  const max = BigInt(input.highest);
  if (direction === "earlier") return first === 1n ? null : {
    from: String(first > length ? first - length : 1n), to: String(first - 1n),
  };
  return last === max ? null : { from: String(last + 1n), to: String(last + length < max ? last + length : max) };
}

/** The earliest endpoint requests age from the start of the check, including any delays. */
export function rangeFresh(now: number, { groupAt, startedAt, checkedAt }: RangeTimes) {
  return [now, groupAt, startedAt, checkedAt].every(Number.isSafeInteger) && startedAt <= checkedAt &&
    checkedAt <= now && groupAt <= checkedAt && freshLedger(now, groupAt, startedAt);
}

const iso = (at: number) => new Date(at).toISOString();

function line(i: string, proposal: ProposalView | undefined, execution: ActivityRow | undefined, detailed: boolean) {
  const lines = execution?.payments ? paymentRecords([execution]) : [];
  const basis = execution?.amount == null ? null
    : execution.payments ? "transfer principal"
    : execution.kind === "swap" ? "swap input" : "collateral";
  return {
    proposal: i,
    account: proposal ? "retained" : "absent",
    proposal_type: proposal?.kind ?? null,
    status: proposal?.status ?? null,
    status_at: proposal ? iso(proposal.statusAt) : null,
    executed_at: execution ? iso(execution.at) : null,
    kind: proposal ? kindOf(proposal) : null,
    title: execution?.title ?? null,
    vault_index: proposal?.vaultIndex === undefined ? null : String(proposal.vaultIndex),
    vault: vaultNumber(execution?.vaultIndex ?? null),
    label: null as string | null,
    quantity_basis: basis,
    asset: execution?.asset ?? null,
    mint: execution?.mint ?? null,
    amount: execution?.amount ?? null,
    transfer_instructions: lines.map(({ from, to, account_type, asset, mint, decimals, amount, raw_amount }) => ({
      from, to, account_type, asset, mint, decimals, amount, raw_amount,
    })),
    coverage: !proposal ? "account absent, past activity unknown"
      : proposal.kind === "batch" ? "batch header only, item activity unknown"
      : execution ? "proposal execution, settlement not checked" : "status only",
    ...(detailed && { action_details: execution?.actionDetails ?? null }),
  };
}

/** This projection never supplies data to the full ledger, ordinary exports, or rent checks. */
export function rangeReport(input: RangeInput, rows: readonly ProposalView[], snapshot: SquadronSnapshot,
  network: Network, times: RangeTimes) {
  if (rangeProblem(input) || snapshot.multisig !== input.multisig || snapshot.transactionIndex !== input.highest
    || !Number.isSafeInteger(snapshot.slot) || snapshot.slot <= 0 || !ProposalViewSchema.array().max(500).safeParse(rows).success
    || !rangeFresh(times.checkedAt, times) || (network !== "devnet" && network !== "mainnet-beta"))
    throw new Error("Invalid report scope");
  const { from, to, multisig, highest } = input;
  const checked = Number(BigInt(to) - BigInt(from) + 1n);
  const pair = rows[0]?.read.endpoints;
  if (rows.length > checked || (pair && !checkEndpointPair(...pair).ok)) throw new Error("Invalid range evidence");
  const retained = new Map<string, ProposalView>();
  for (const p of rows) {
    if (p.multisig !== multisig || p.threshold !== snapshot.threshold || !p.read.match || !index(p.index)
      || retained.has(p.index) || BigInt(p.index) < BigInt(from) || BigInt(p.index) > BigInt(to)
      || !pair || p.read.endpoints.some((url, i) => url !== pair[i])
      || p.statusAt <= 0 || p.statusAt > times.checkedAt || p.pdas.proposal !== proposalPda(multisig, p.index)
      || p.pdas.transaction !== transactionPda(multisig, p.index)) throw new Error("Invalid proposal evidence");
    for (const key of [multisig, p.pdas.proposal, p.pdas.transaction]) {
      const receipts = p.read.accounts.filter(a => a.address === key);
      if (receipts.length !== 1 || receipts[0]!.slot < snapshot.slot) throw new Error("Missing paired account evidence");
    }
    retained.set(p.index, p);
  }
  const executions = activityRows(rows, { snapshot, labels: {}, contacts: [], prices: {}, settlements: {} });
  const detailed = executions.some(row => row.actionDetails);
  const byNumber = new Map(executions.map(r => [r.index, r]));
  // One row for *every* checked index, including an entirely empty interval.
  const records = Array.from({ length: checked }, (_, offset) => {
    const id = String(BigInt(from) + BigInt(offset));
    return line(id, retained.get(id), byNumber.get(id), detailed);
  });
  const scope = {
    network, multisig, first_inclusive: from, last_inclusive: to, highest,
    indexes_checked: checked, absent_accounts: checked - rows.length,
    retained_proposals: rows.length, executed_proposals: executions.length,
    batch_headers: rows.filter(p => p.kind === "batch").length,
    squadron_observed_at: iso(times.groupAt), check_started_at: iso(times.startedAt), checked_at: iso(times.checkedAt),
    vaults: "all", filters: "none",
  };
  return { scope, rows: records };
}

export type RangeReport = ReturnType<typeof rangeReport>;

/** Add local names only to the selected copy of an already checked interval. */
export function withRangeLabels(report: RangeReport, snapshot: SquadronSnapshot,
  labels: Readonly<Record<string, string | undefined>>): RangeReport {
  if (snapshot.multisig !== report.scope.multisig || snapshot.transactionIndex !== report.scope.highest)
    throw new Error("Report no longer matches this squadron");
  const names = new Map(snapshot.vaults.map(v => [String(v.index), v.name]));
  return {
    scope: report.scope,
    rows: report.rows.map(row => !row.executed_at ? row : {
      ...row, label: labels[row.proposal] || null,
      vault: row.vault_index === null ? null : names.get(row.vault_index) ?? row.vault,
    }),
  };
}

export function rangeCsv({ scope, rows }: RangeReport): string {
  const fields = Object.keys(rows[0]!);
  const columns = [...Object.keys(scope), ...fields];
  const lines = [columns.join(",")];
  for (const row of rows) {
    const cells = [...Object.values(scope), ...Object.values(row)];
    lines.push(cells.map(v => reportCell(v == null ? null : Array.isArray(v) ? JSON.stringify(v) : String(v))).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export function rangeFile({ scope }: RangeReport, ext: "csv" | "json"): string {
  return `opensquadron-activity-${scope.network}-${scope.multisig}-range-${scope.first_inclusive}-${scope.last_inclusive}.${ext}`;
}
