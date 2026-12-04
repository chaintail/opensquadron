/**
 * The S19 states of docs/design/screens/cut1/S19-positions.md, as edits of the local data set.
 * Jupiter positions take the real position address of their owner vault, so "Close" builds.
 */
import type { PerpPosition, ProposalView } from "@opensquadron/contracts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { withVaultAccounts } from "../testdata.ts";

export const STATES = ["default", "pending", "closing", "refund", "review", "stop", "empty", "loading", "error", "stale", "percolator", "watch"] as const;
export type StateName = (typeof STATES)[number];

export function editData(data: FixtureData, state: StateName): FixtureData {
  const [solRaw, btcRaw, percolator] = data.positions as [PerpPosition, PerpPosition, PerpPosition];
  const sol = withVaultAccounts(solRaw);
  const btc = withVaultAccounts(btcRaw);
  const request = btcRaw.pending?.state === "pending" ? btcRaw.pending.request : sol.account;
  let positions: PerpPosition[] = [sol];
  const proposals: ProposalView[] = [...data.proposals];
  switch (state) {
    case "pending":
      positions = [sol, btc];
      break;
    case "closing": {
      positions = [{ ...sol, pending: { state: "pending", request, expiresAt: 1796385645000 } }];
      const last = proposals.reduce((a, b) => (BigInt(b.index) > BigInt(a.index) ? b : a));
      proposals.push({ ...last, index: (BigInt(last.index) + 1n).toString(), status: "executed", actions: [{ kind: "perp.close", venue: "jupiter", market: "SOL", side: "short", limitPrice: "139.582", settle: "keeper", account: sol.account }] });
      break;
    }
    case "refund":
      positions = [sol, { ...btc, pending: { state: "refundPending", request } }];
      break;
    case "review":
      positions = [{ ...sol, health: "0.35", liquidationPrice: "158.90" }];
      break;
    case "stop":
      positions = [{ ...sol, health: "0.12", liquidationPrice: "146.10" }];
      break;
    case "empty":
      positions = [];
      break;
    case "stale":
      data.markets = data.markets.map((m) => ({ ...m, mark: { ...m.mark, stale: true } }));
      break;
    case "percolator":
      positions = [sol, btc, percolator];
      break;
    default:
      break;
  }
  return { ...data, positions, proposals };
}
