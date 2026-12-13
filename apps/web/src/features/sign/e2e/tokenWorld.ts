/** Transfer-only test handoff. The second device receives the actual Squads message
 * from the proposal builder plus fresh account bytes. No import labels are passed. */
import { createBank } from "../../send/dev/bank.ts";
import { RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { packedPayment } from "../../import/check/packed.ts";
import type { PackedOptions } from "../../import/check/packed.ts";
import { attachTokens } from "../../import/check/tokenBank.ts";
import { analyse, planImport, prepareImport, recheckImport, simulateImport } from "../../import/plan.ts";
import type { storedWorld } from "./storedWorld.ts";

export async function setTokenPayment(f: Awaited<ReturnType<typeof storedWorld>>, options: PackedOptions = {}) {
  const creator = TREASURER;
  const bank = createBank({ createKey: RECIPIENT, threshold: 1, timeLock: 0, rentCollector: null, tokens: [],
    vaultLamports: 7_000_000_000n, members: [{ key: creator, mask: 1 }, { key: f.key, mask: 6 }] });
  if (creator === f.key || bank.vault !== f.vault || bank.multisig !== f.multisig)
    throw new Error("Expected a different proposing member of the same squadron.");
  const packet = packedPayment(bank.vault, options);
  attachTokens(bank.rpc, packet);
  const input = { multisig: bank.multisig, creator, vaultIndex: 0 };
  const analysis = analyse(packet.message, input.multisig, 0);
  const planned = await planImport(bank.rpc, input, analysis);
  const simulation = await simulateImport(bank.rpc, planned, creator);
  const prepared = await prepareImport(bank.rpc, input, planned, false);
  if (!prepared.ok || simulation.verdict !== "confirmed") throw new Error("Could not prepare the test payment.");
  await recheckImport(bank.rpc, input, planned, false, simulation, prepared.value);
  const message = prepared.value.checked.squads[0]!.innerMessage!;
  f.setMessage(message, [], creator);
  for (const [address, row] of packet.rows) f.pools.set(address, { owner: row.owner, data: Uint8Array.from(row.data) });
  return { packet, message, digest: analysis.payloadHash };
}
