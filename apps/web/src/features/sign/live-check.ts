/**
 * The live signing check, run by hand against a real squadron. It reads both endpoints, builds the
 * action's transaction and runs `verifyPrepared`, then stops: nothing is signed or sent.
 *
 *   OPENSQUADRON_RPC_A=… OPENSQUADRON_RPC_B=… OPENSQUADRON_MULTISIG=… OPENSQUADRON_INDEX=… \
 *   OPENSQUADRON_KEY=… OPENSQUADRON_ACTION=approve node src/features/sign/live-check.ts
 *
 * The endpoints must be on two different domains. Keyed endpoints carry the key in the URL.
 */
import "./runtime.ts";
import { actionFromSlug, blockFor } from "./model.ts";
import { createLiveEngine } from "./live.ts";
import { checkBeforeWallet } from "./intent.ts";

const env = (globalThis as unknown as { process: { env: Record<string, string | undefined>; exitCode?: number } }).process;
const need = (k: string): string => {
  const v = env.env[k];
  if (!v) throw new Error(`Set ${k}.`);
  return v;
};

const pair = [need("OPENSQUADRON_RPC_A"), need("OPENSQUADRON_RPC_B")] as const;
const multisig = need("OPENSQUADRON_MULTISIG");
const index = need("OPENSQUADRON_INDEX");
const key = need("OPENSQUADRON_KEY");
const action = actionFromSlug(env.env.OPENSQUADRON_ACTION ?? "approve");
if (!action) throw new Error("OPENSQUADRON_ACTION is approve, reject, cancel, execute or approve-and-execute.");

const engine = createLiveEngine(pair);
const read = await engine.read(multisig, index);
if (read.kind === "mismatch") {
  console.log("Endpoints disagree. Nothing to sign.");
  env.exitCode = 1;
} else {
  console.log(`#${index} ${read.status}, ${read.actions.length} actions, ${read.flags.length} flags`);
  const block = blockFor(action, read, key, Date.now());
  if (block) {
    console.log("Not offered:", JSON.stringify(block));
  } else {
    const prepared = await engine.prepare(action, read, key);
    const verdict = checkBeforeWallet(prepared, key, { action, multisig, index, vaultIndex: read.vaultIndex, payload: read.payload }, read.transactionAccount);
    console.log(verdict.ok ? "verifyPrepared: ok. Stopped before the wallet." : `verifyPrepared refused: ${verdict.refusal.message}`);
    if (!verdict.ok) env.exitCode = 1;
  }
}
