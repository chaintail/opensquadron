/**
 * Programmatic rehearsal approve runner used both by offline `@opensquadron/testkit` verification
 * tests and as a helper for the scheduled rehearsal browser job.
 *
 * Uses the exact same production signing stack (`createLiveEngine` + `checkBeforeWallet` /
 * `verifyPrepared` + Ed25519 signing) as the release web app.
 */
import type { Keypair } from "@solana/web3.js";
import type { Address, U64 } from "@opensquadron/contracts";
import { SQUADS_PROGRAM_ID, loadProposals } from "@opensquadron/squads";
import { SolanaRpc } from "@opensquadron/solana";
import { createLiveEngine } from "../../src/features/sign/live.ts";
import { checkBeforeWallet, payerSigned, sameMessage } from "../../src/features/sign/intent.ts";
import { blockFor } from "../../src/features/sign/model.ts";
import { signTransactionBytes } from "../support/wallet.ts";
import type { RehearsalReceipt } from "./rig.ts";

export interface RehearsalApproveOptions {
  readonly mode: "testkit" | "mainnet";
  readonly endpoints: readonly [string, string];
  readonly multisig: Address;
  readonly proposalIndex: U64;
  readonly signer: Keypair;
}

/**
 * Finds the highest-index active proposal on `multisig` that `voter` has not yet approved or
 * rejected. Used by the scheduled rehearsal job when `OSQ_REHEARSAL_PROPOSAL_INDEX` is not pinned.
 */
export async function findApprovableProposal(
  endpoints: readonly [string, string],
  multisig: Address,
  voter: Address,
): Promise<U64 | null> {
  const rpc = new SolanaRpc([endpoints[0], endpoints[1]]);
  const proposals = await loadProposals(rpc, multisig, { limit: 20 });
  const candidate = proposals.find(
    (p) => p.status === "active" && !p.stale && !p.approved.includes(voter) && !p.rejected.includes(voter),
  );
  return candidate?.index ?? null;
}

/**
 * Runs the full two-endpoint read -> decode -> build -> `verifyPrepared` -> Ed25519 sign ->
 * send -> confirm -> post-read approval flow and returns a structured receipt.
 */
export async function executeRehearsalApprove(options: RehearsalApproveOptions): Promise<RehearsalReceipt> {
  const { mode, endpoints, multisig, proposalIndex, signer } = options;
  const voter = signer.publicKey.toBase58();
  const engine = createLiveEngine(endpoints);

  const read = await engine.read(multisig, proposalIndex);
  if (read.kind === "mismatch") {
    throw new Error("Endpoints disagreed during rehearsal read; nothing signed");
  }
  const block = blockFor("approve", read, voter, Date.now());
  if (block) {
    throw new Error(`Approve blocked before signing: ${block.kind}`);
  }

  const prepared = await engine.prepare("approve", read, voter);
  const verdict = checkBeforeWallet(
    prepared,
    voter,
    {
      action: "approve",
      multisig,
      index: proposalIndex,
      vaultIndex: read.vaultIndex,
      payload: read.payload,
    },
    read.transactionAccount,
  );
  if (!verdict.ok) {
    throw new Error(`verifyPrepared refused rehearsal transaction: ${verdict.refusal.message}`);
  }

  const { signedB64, signature } = signTransactionBytes(Buffer.from(verdict.bytes).toString("base64"), signer);
  const signedBytes = new Uint8Array(Buffer.from(signedB64, "base64"));
  if (!sameMessage(verdict.bytes, signedBytes) || !payerSigned(signedBytes)) {
    throw new Error("Signed transaction bytes did not match verified message");
  }

  const sentSig = await engine.send(signedB64);
  if (sentSig !== signature) {
    throw new Error(`Submitted signature ${sentSig} differed from signed signature ${signature}`);
  }
  const status = await engine.confirm(sentSig, prepared.lastValidBlockHeight);
  if (status.err !== null) {
    throw new Error(`Rehearsal approve failed on chain: ${status.err}`);
  }

  const after = await engine.read(multisig, proposalIndex);
  if (after.kind === "mismatch") {
    throw new Error("Endpoints disagreed after rehearsal approve");
  }
  if (!after.approved.includes(voter)) {
    throw new Error(`Voter ${voter} was not recorded in proposal #${proposalIndex} approvals`);
  }

  return {
    format: "opensquadron-rehearsal-approve-v1",
    mode,
    status: "PASS",
    multisig,
    proposalIndex,
    action: "approve",
    programId: SQUADS_PROGRAM_ID,
    signer: voter,
    signature: sentSig,
    slot: status.slot,
    endpoints,
    approvedAfter: after.approved,
    proposalStatusAfter: after.status,
    observedAt: new Date().toISOString(),
  };
}
