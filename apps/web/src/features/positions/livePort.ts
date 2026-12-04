/**
 * Release builds: the close source on the device's own RPC pair (Settings, "the two endpoints the
 * signing path compares") and the connected wallet. No server builds, holds or signs anything here.
 *
 * Submit: the Squads builder prepares `vault_transaction_create`, `proposal_create` and
 * `proposal_approve` (one transaction, or a buffer sequence for a large message); each step is signed
 * by the wallet and sent to the primary endpoint, in order, each confirmed before the next.
 */
import "./nodeGlobals.ts";
import type { Address, Ctx, PerpPosition, PreparedTx, Rpc, SquadronSnapshot } from "@opensquadron/contracts";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { SolanaRpc } from "@opensquadron/solana";
import { JUPITER_PROGRAM_ID, buildClose, decode } from "@opensquadron/venue-jupiter";
import { VersionedTransaction } from "@solana/web3.js";
import { buildCloseDraft, checkDraftUnchanged, CLOSE_FRACTION, CLOSE_SLIPPAGE_BPS } from "./close.ts";
import type { ClosePort, ClosePortDeps, CloseVenue } from "./close.ts";

const JUPITER: CloseVenue = { id: "jupiter", programId: JUPITER_PROGRAM_ID, buildClose, decode };
const CONFIRM_TRIES = 60;
const CONFIRM_STEP_MS = 1000;

function rpcFor(deps: ClosePortDeps): Rpc {
  if (!deps.pair.ok) throw new Error("Settings name no second endpoint");
  return new SolanaRpc([...deps.pair.pair]);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function toB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function confirmed(rpc: Rpc, sig: string): Promise<void> {
  for (let i = 0; i < CONFIRM_TRIES; i++) {
    const [st] = await rpc.getSignatureStatuses([sig]);
    if (st?.err) throw new Error("The transaction failed on chain");
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    await new Promise((r) => setTimeout(r, CONFIRM_STEP_MS));
  }
  throw new Error("The transaction was not confirmed");
}

export function createClosePort(deps: ClosePortDeps): ClosePort {
  return {
    venues: ["jupiter"],
    async build(position: PerpPosition, snapshot: SquadronSnapshot) {
      const ctx: Ctx = { rpc: rpcFor(deps), now: Date.now() };
      return buildCloseDraft({ position, snapshot, ctx, venue: JUPITER });
    },
    async submit(draft, creator: Address) {
      const sign = deps.signTransaction;
      if (!sign) throw new Error("No wallet to sign with");
      const rpc = rpcFor(deps);
      const ctx: Ctx = { rpc, now: Date.now() };
      // After an index collision the request address moves with the index; the rebuilt plan must
      // decode to the same close, or nothing is returned.
      const builders = createSquadsWriteBuilders(rpc, async (env) => {
        const plan = await JUPITER.buildClose(ctx, draft.position, CLOSE_FRACTION, CLOSE_SLIPPAGE_BPS, env);
        checkDraftUnchanged(plan, draft, JUPITER);
        return plan;
      });
      const txs: PreparedTx[] = await builders.createProposal({ multisig: draft.env.multisig, creator, plan: draft.plan, alsoApprove: true });
      let index: string | undefined;
      for (const prepared of [...txs].sort((a, b) => (a.sequence?.step ?? 0) - (b.sequence?.step ?? 0))) {
        if (prepared.feePayer !== creator) throw new Error("Fee payer is not the connected key");
        const signed = await sign(VersionedTransaction.deserialize(fromB64(prepared.txB64)));
        const sig = await rpc.send(toB64(signed.serialize()));
        await confirmed(rpc, sig);
        index = prepared.transactionIndex ?? index;
      }
      if (index === undefined) throw new Error("No proposal index");
      return { index };
    },
  };
}
