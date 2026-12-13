import type { AccountInfo, Rpc, SimulationResult } from "@opensquadron/contracts";
import { decodeMultisig, decodeSquadsAccount } from "@opensquadron/squads";
import { programConfigPda } from "@opensquadron/txcheck";
import { compare, fromRaw, subtract } from "@opensquadron/risk";
import { CreateStop, EndpointMismatchError, verifiedRead } from "./engine.ts";
import type { DeviceRpc, Fee, Prepared } from "./engine.ts";

const SYSTEM = "11111111111111111111111111111111";

export interface Quote {
  fee: Fee;
  rent: string;
  network: string;
  total: string;
  balance: string;
}

function lamports(text: string): string {
  try { return fromRaw(text, 0); }
  catch { throw new EndpointMismatchError(); }
}

/** The on-chain member array may be sorted by key, unlike the form and the instruction. */
export function matchesCreation(account: AccountInfo, value: Prepared): boolean {
  if (account.address !== value.multisig) return false;
  const ix = value.checked.squads[0]?.decoded;
  if (!ix || ix.name !== "multisig_create_v2") return false;
  const expected = ix.args;
  const actual = decodeMultisig(account);
  return actual.createKey.toBase58() === value.prepared.requiredSigners[1] &&
    actual.configAuthority.toBase58() === SYSTEM && actual.threshold === expected.threshold &&
    actual.timeLock === expected.timeLock && (actual.rentCollector?.toBase58() ?? null) === expected.rentCollector &&
    actual.members.length === expected.members.length &&
    actual.members.every(({ key, permissions }) => expected.members.some((m) => m.key === key.toBase58() && m.mask === permissions.mask));
}

function simulatedAmounts(result: SimulationResult, value: Prepared, balance: string, fee: string, slot: number) {
  if (!Number.isSafeInteger(result.slot) || Math.abs(result.slot - slot) > 150) throw new EndpointMismatchError();
  if (result.err !== null) {
    if (/blockhashnotfound/i.test(result.err)) throw new CreateStop("expired", "Expired blockhash.");
    if ([result.err, ...result.logs].some((s) => /insufficient|not enough (?:lamports|funds)|negative lamports/i.test(s))) {
      throw new CreateStop("unfunded", "Not enough SOL.");
    }
    throw new CreateStop("simulation", "Simulation failed.");
  }
  const [payer, created] = result.accounts ?? [];
  if (!payer || !created || payer.address !== value.prepared.feePayer || payer.owner !== SYSTEM || payer.executable ||
    payer.slot !== result.slot || created.slot !== result.slot || !matchesCreation(created, value)) throw new EndpointMismatchError();
  const rent = lamports(created.lamports);
  const total = subtract(balance, lamports(payer.lamports));
  const network = subtract(subtract(total, rent), fee);
  if (compare(rent, "0") <= 0 || compare(network, "0") <= 0) throw new EndpointMismatchError();
  return { rent, network, total, balance };
}

/**
 * Compare both simulations of the verified, wallet-unsigned transaction. The new account's
 * lamports give the actual rent reservation for this roster. Subtract that and the verified
 * program charge from the payer delta to obtain the network fee without guessing constants.
 */
export async function quoteCreation(
  rpc: DeviceRpc, endpoints: readonly [Rpc, Rpc], value: Prepared, previous?: Quote, minSlot = 0,
): Promise<Quote> {
  const payer = value.prepared.feePayer;
  const [first, second] = endpoints;
  if (!first.endpoint || !second.endpoint || first.endpoint === second.endpoint) throw new EndpointMismatchError();
  const { accounts } = await verifiedRead(rpc, [programConfigPda(), payer, value.multisig], Math.max(previous?.fee.slot ?? 0, minSlot));
  const [program, wallet, existing] = accounts;
  if (existing || !program) throw new EndpointMismatchError();
  if (!wallet) throw new CreateStop("unfunded", "Missing fee payer.");
  if (wallet.owner !== SYSTEM || wallet.executable) throw new CreateStop("invalid", "Invalid fee payer.");
  const config = decodeSquadsAccount(program, "ProgramConfig");
  const charge = lamports(config.multisigCreationFee.toString());
  const balance = lamports(wallet.lamports);
  if (compare(balance, charge) <= 0) throw new CreateStop("unfunded", "Not enough SOL.");
  if (config.treasury.toBase58() !== value.checked.squads[0]?.accounts.treasury) throw new CreateStop("changed", "Treasury changed.");
  const [a, b] = await Promise.all(endpoints.map((endpoint) => endpoint.simulate(value.prepared.txB64, {
    sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed", accounts: [payer, value.multisig],
  })));
  if (!a || !b || a.err !== b.err || Math.abs(a.slot - b.slot) > 150) throw new EndpointMismatchError();
  const left = simulatedAmounts(a, value, balance, charge, program.slot);
  const right = simulatedAmounts(b, value, balance, charge, program.slot);
  if (left.total !== right.total || left.rent !== right.rent ||
    a.accounts?.[1]?.dataB64 !== b.accounts?.[1]?.dataB64) throw new EndpointMismatchError();
  const fee = { lamports: charge, sol: fromRaw(charge, 9), slot: program.slot };
  if (previous && (previous.fee.lamports !== fee.lamports || previous.rent !== left.rent ||
    previous.total !== left.total || previous.balance !== left.balance)) throw new CreateStop("changed", "Costs or balance changed.");
  return { ...left, fee };
}
