/** Synthetic decoded rows for the Activity model and development-only reader. */
import type { DecodedAction, ProposalView } from "@opensquadron/contracts";
import { proposalPda, transactionPda } from "@opensquadron/squads";
import { createFixtureData, FIXTURE_OBSERVED_AT, FIXTURE_USDC } from "../../../data/fixture/index.ts";

const d = createFixtureData();
export const group = { ...d.snapshot, slot: 100, transactionIndex: "600", staleTransactionIndex: "0" };
const { multisig } = group;
const account = (index: number) => group.members[index]!.key;
const asset = { mint: FIXTURE_USDC, symbol: "FORGED_SYMBOL", decimals: 6 };
function order(market: string, index: number, sizeUsd: string, amount: string) {
  return { kind: "perp.open", venue: "jupiter", account: account(index), side: "short", market,
    sizeUsd, limitPrice: "135.000001", collateral: { asset, amount }, settle: "keeper" } as const;
}
export const sol = order("SOL", 0, "14.97", "5");
export const btc = order("BTC", 1, "17.123456", "7.000001");
export const payment = { kind: "transfer", asset: { mint: "SOL", decimals: 9, symbol: "FORGED" },
  from: group.vaults[0]!.address, to: account(2), amount: "9007199.254740993" } as const;
export const unknown = { kind: "unknown", programId: account(3), accounts: [], dataHex: "deadbeef" } satisfies DecodedAction;

export function proposal(index: string, actions: DecodedAction[], status: ProposalView["status"] = "executed"): ProposalView {
  const base = d.proposals.find(row => row.index === "4")!;
  const pdas = { proposal: proposalPda(multisig, index), transaction: transactionPda(multisig, index) };
  const endpoints: [string, string] = ["https://one.test/private-url", "https://two.test/"];
  const accounts = [multisig, pdas.proposal, pdas.transaction].map(address => ({ address, slot: group.slot, dataHash: "a".repeat(64) }));
  return { ...base, multisig, index, pdas, status, statusAt: FIXTURE_OBSERVED_AT + Number(index),
    vaultIndex: 0, memo: "PRIVATE_MEMO", actions, read: { accounts, endpoints, match: true } };
}
export const rows = [
  proposal("600", [sol]),
  proposal("599", [sol, btc]),
  proposal("598", [btc, sol], "active"),
  proposal("597", [payment, { kind: "memo", detail: "PRIVATE_MEMO" }, btc, unknown]),
];
