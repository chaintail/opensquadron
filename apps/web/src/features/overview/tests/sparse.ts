import { vaultPda } from "@opensquadron/squads";
import type { FixtureData } from "../../../data/fixture/index.ts";

/** Only vault 7 is funded. Vault 255 is discovered from a spending limit. No
 * recorded data is edited and no public key here can initiate a signature. */
export function sparse(data: FixtureData) {
  const { snapshot, overview } = data;
  snapshot.vaults = [255, 0, 7].map(index => ({ index, address: vaultPda(snapshot.multisig, index) }));
  snapshot.spendingLimits = [{ ...snapshot.spendingLimits[0]!, vaultIndex: 255 }];
  const sol = overview.balances[0]!;
  const balances = snapshot.vaults.map(v => ({
    ...sol, owner: v.address, vaultIndex: v.index,
    amount: v.index === 7 ? "1250000000" : "0",
    valueUsd: v.index === 7 ? "172.75" : "0",
  }));
  data.positions = [];
  data.overview = {
    snapshot, balances, navUsd: "172.75", liquidReservesUsd: "0",
    exposure: [{ asset: "SOL", spotUsd: "172.75", perpUsd: "0", netUsd: "172.75", grossUsd: "172.75", navSharePct: "100" }],
    pendingCount: overview.pendingCount, observedAt: overview.observedAt,
  };
  return data;
}
