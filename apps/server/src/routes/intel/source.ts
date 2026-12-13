import { readTreasury } from "@opensquadron/agent";
import type { TreasuryRead } from "@opensquadron/agent";
import { PerpPositionSchema, ValuedBalanceSchema } from "@opensquadron/contracts";
import type { Address, DecodedAction, ProposalView, RiskFlag, RpcClient, SquadronSnapshot, U64 } from "@opensquadron/contracts";
import { decodeConfigTransaction, decodeInstructions, decompileStoredMessage, parseStoredMessage } from "@opensquadron/decode";
import { checkedTreasuryTime } from "@opensquadron/risk";
import { loadProposalContext, loadProposalHistory, loadProposals } from "@opensquadron/squads";
import { decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import type { ReadSource } from "../read/index.ts";

type TreasuryReaders = Pick<ReadSource, "balances" | "balancesWithEvidence" | "positionsWithEvidence"> &
  Partial<Pick<ReadSource, "positions">>;

/** Everything the route reads from chain. A missing venue reader leaves the valuation unavailable. */
export interface IntelSource extends TreasuryReaders {
  snapshot: ReadSource["snapshot"];
  /** The decoded proposal at `index`, or null when the squadron has none there. */
  proposal(snapshot: SquadronSnapshot, index: U64): Promise<ProposalView | null>;
  /** Decoded recent proposals. `unreadable` counts those that could not be decoded; they are left out. */
  history(snapshot: SquadronSnapshot): Promise<{ proposals: ProposalView[]; unreadable: number }>;
}

/** Reuse the verified snapshot so all legs, the proposal and its history refer to the same squadron. */
export async function readIntelTreasury(
  source: TreasuryReaders, snapshot: SquadronSnapshot, started: number, now: () => number,
): Promise<TreasuryRead> {
  const read = await readTreasury({
    snapshot: async () => snapshot,
    balances: s => source.balances(s),
    positions: async s => {
      if (!source.positions) throw new Error("Venue positions unavailable");
      return source.positions(s);
    },
    ...(source.balancesWithEvidence ? { balancesWithEvidence: source.balancesWithEvidence.bind(source) } : {}),
    ...(source.positionsWithEvidence ? { positionsWithEvidence: source.positionsWithEvidence.bind(source) } : {}),
  }, snapshot.multisig, now);
  return {
    snapshot,
    balances: ValuedBalanceSchema.array().parse(read.balances),
    positions: PerpPositionSchema.array().parse(read.positions),
    ...(read.idleEquity !== undefined ? { idleEquity: read.idleEquity } : {}),
    observedAt: Math.min(checkedTreasuryTime({ observedAt: started }, now()), read.observedAt),
  };
}

/** Proposals scanned back from the newest for recipient novelty and duplicate checks. */
export const HISTORY_LIMIT = 50;

const DECODE_CONCURRENCY = 3;
const VENUE_DECODERS = [decodeJupiter, decodePercolator];

/** A proposal kind this route does not decode. Never rendered as a pass. */
export class UnsupportedProposal extends Error {}

/** Vault messages decode through their lookup tables and the venue decoders; config transactions through the config decoder. */
export async function decodeProposalView(
  rpc: RpcClient, snapshot: SquadronSnapshot, view: ProposalView, signal = AbortSignal.timeout(60_000),
): Promise<ProposalView> {
  signal.throwIfAborted();
  if (view.multisig !== snapshot.multisig) throw new Error("Proposal belongs to a different squadron");
  const context = () => loadProposalContext(rpc, view, {
    minContextSlot: snapshot.slot, expectedTransactionIndex: snapshot.transactionIndex, signal,
  });
  if (view.kind === "config") {
    const { transaction, read } = await context();
    const decoded = decodeConfigTransaction(transaction, snapshot, { proposal: view });
    if (decoded.index !== view.index || decoded.creator !== view.creator) throw new Error("Config transaction changed");
    return { ...view, read, actions: decoded.actions, flags: decoded.flags };
  }
  if (view.kind !== "vault" || !view.innerMessageB64) throw new UnsupportedProposal(`Proposal kind ${view.kind} is not decoded`);
  const bytes = new Uint8Array(Buffer.from(view.innerMessageB64, "base64"));
  // SQ-01 exposes compact SmallVec bytes. Raw account slices have a different layout.
  const message = parseStoredMessage(bytes, "compact");
  const { lookupTables, read } = message.addressTableLookups.length ? await context() : { lookupTables: [], read: view.read };
  const actions: DecodedAction[] = [];
  const flags: RiskFlag[] = [];
  for (const ix of decompileStoredMessage(message, { lookupTables })) {
    const venue = VENUE_DECODERS.map((decode) => decode(ix)).find((action) => action !== null);
    if (venue) { actions.push(venue); continue; }
    const result = decodeInstructions([ix]);
    actions.push(...result.actions);
    flags.push(...result.flags);
  }
  return { ...view, read, actions, flags };
}

/** The chain-backed source: Squads reads on two endpoints, decoded here, balances and snapshot from the read path source. */
export function createIntelSource(rpc: RpcClient, read: Pick<ReadSource, "snapshot"> & TreasuryReaders): IntelSource {
  return {
    snapshot: s => read.snapshot(s),
    balances: s => read.balances(s),
    ...(read.positions ? { positions: read.positions.bind(read) } : {}),
    ...(read.balancesWithEvidence ? { balancesWithEvidence: read.balancesWithEvidence.bind(read) } : {}),
    ...(read.positionsWithEvidence ? { positionsWithEvidence: read.positionsWithEvidence.bind(read) } : {}),
    async proposal(snapshot, index) {
      if (index === "0") return null;
      const signal = AbortSignal.timeout(60_000);
      const rows = await loadProposalHistory(rpc, snapshot.multisig, {
        mode: { index }, minContextSlot: snapshot.slot, expectedTransactionIndex: snapshot.transactionIndex, signal,
      });
      const row = rows[0];
      if (!row || row.index !== index) return null;
      return decodeProposalView(rpc, snapshot, row, signal);
    },
    async history(snapshot) {
      const rows = await loadProposals(rpc, snapshot.multisig as Address, { limit: HISTORY_LIMIT, minContextSlot: snapshot.slot });
      const signal = AbortSignal.timeout(60_000);
      const proposals: ProposalView[] = [];
      for (let i = 0; i < rows.length && !signal.aborted; i += DECODE_CONCURRENCY) {
        const group = rows.slice(i, i + DECODE_CONCURRENCY);
        const settled = await Promise.allSettled(group.map(row => decodeProposalView(rpc, snapshot, row, signal)));
        for (const result of settled) if (result.status === "fulfilled") proposals.push(result.value);
      }
      return { proposals, unreadable: rows.length - proposals.length };
    },
  };
}
