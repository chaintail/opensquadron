/**
 * Offline proof of the rehearsal approve path against the local LiteSVM mainnet copy
 * (`@opensquadron/testkit`), exercising the real production `createLiveProvider` (WEB-02b),
 * `createLiveEngine` (WEB-07), `verifyPrepared` (`@opensquadron/txcheck`), real Ed25519 signing,
 * and Squads v4 execution with `sigverify: true`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { SolanaRpc } from "@opensquadron/solana";
import { SQUADS_PROGRAM_ID, proposalPda } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
import { createLiveProvider } from "../../src/data/live/index.ts";
import { createLiveEngine } from "../../src/features/sign/live.ts";
import { checkBeforeWallet } from "../../src/features/sign/intent.ts";
import { encodeBase58, signTransactionBytes } from "../support/wallet.ts";
import { assertVoterOnSquadron, loadRehearsalRig, parseVoterKey, writeRehearsalReceipt } from "./rig.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { executeRehearsalApprove, findApprovableProposal } from "./flow.ts";

test("proof/rig.json defines the mainnet rehearsal squadron and two independent RPC endpoints", () => {
  const rig = loadRehearsalRig();
  assert.equal(rig.multisig, "87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt");
  assert.equal(rig.vault, "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE");
  assert.equal(rig.threshold, 2);
  assert.equal(rig.timeLockSec, 60);
  assert.equal(rig.voters.length, 2);
  assert.ok(rig.agent);
  assert.notEqual(new URL(rig.endpoints[0]).hostname, new URL(rig.endpoints[1]).hostname);
});

test("parseVoterKey accepts JSON array, base58, and base64 secrets without leaking secret material", () => {
  const ephemeral = Keypair.generate();
  const expectedPubkey = ephemeral.publicKey.toBase58();

  const fromJson = parseVoterKey(JSON.stringify([...ephemeral.secretKey]));
  assert.equal(fromJson.publicKey.toBase58(), expectedPubkey);

  const fromBase58 = parseVoterKey(encodeBase58(ephemeral.secretKey));
  assert.equal(fromBase58.publicKey.toBase58(), expectedPubkey);

  const fromBase64 = parseVoterKey(Buffer.from(ephemeral.secretKey).toString("base64"));
  assert.equal(fromBase64.publicKey.toBase58(), expectedPubkey);

  const fromSeed = parseVoterKey(Buffer.from(ephemeral.secretKey.subarray(0, 32)).toString("base64"));
  assert.equal(fromSeed.publicKey.toBase58(), expectedPubkey);

  assert.throws(() => parseVoterKey(undefined), /Missing voter key secret/);
  assert.throws(() => parseVoterKey(""), /Missing voter key secret/);
  const bogus = "definitely-not-a-valid-key-material-token";
  assert.throws(
    () => parseVoterKey(bogus),
    (error: unknown) => error instanceof Error && !error.message.includes(bogus),
  );

  assert.equal(assertVoterOnSquadron(ephemeral, [expectedPubkey]), expectedPubkey);
  assert.throws(() => assertVoterOnSquadron(ephemeral, [Keypair.generate().publicKey.toBase58()]), /not a voter/);
});

test("rehearsal approve flow executes end-to-end against LiteSVM dual-RPC endpoints", async () => {
  const chain = await startRehearsalChain();
  const receiptDir = mkdtempSync(join(tmpdir(), "opensquadron-rehearsal-test-"));
  try {
    // 1. Live browser read-path provider (WEB-02b) verifies accounts across both independent loopback endpoints.
    const provider = createLiveProvider({
      rpcEndpoints: [chain.endpoints[0], chain.endpoints[1]],
      squadrons: [chain.multisig],
      venues: createVenueRegistry({ venues: [], readGateFile: async () => null }),
    });
    const ctx = { signal: new AbortController().signal };
    const snapshot = await provider.read("useSquadron", { multisig: chain.multisig }, ctx);
    assert.equal(snapshot.multisig, chain.multisig);
    assert.equal(snapshot.threshold, 2);
    assert.equal(snapshot.timeLockSec, 60);
    assert.equal(snapshot.members.length, 3);

    const proposals = await provider.read("useProposals", { multisig: chain.multisig }, ctx);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]!.index, "1");
    assert.equal(proposals[0]!.status, "active");
    assert.equal(proposals[0]!.actions[0]!.kind, "transfer");

    const singleProposal = await provider.read("useProposal", { multisig: chain.multisig, index: "1" }, ctx);
    assert.equal(singleProposal.index, "1");
    assert.equal(singleProposal.status, "active");

    // 2. Discover an approvable proposal for voter1 and execute the live approve flow (WEB-07).
    const foundIndex = await findApprovableProposal(chain.endpoints, chain.multisig, chain.voter1.publicKey.toBase58());
    assert.equal(foundIndex, "1");

    const receipt = await executeRehearsalApprove({
      mode: "testkit",
      endpoints: chain.endpoints,
      multisig: chain.multisig,
      proposalIndex: foundIndex!,
      signer: chain.voter1,
    });
    assert.equal(receipt.status, "PASS");
    assert.equal(receipt.programId, SQUADS_PROGRAM_ID);
    assert.equal(receipt.signer, chain.voter1.publicKey.toBase58());
    assert.match(receipt.signature, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    assert.deepEqual(receipt.approvedAfter, [chain.voter1.publicKey.toBase58()]);
    assert.equal(receipt.proposalStatusAfter, "active");
    assert.ok(chain.requestCounts.primary > 0 && chain.requestCounts.secondary > 0);

    // 3. Verify receipt persistence contains no secret material.
    const receiptFile = join(receiptDir, "rehearsal-approve.json");
    writeRehearsalReceipt(receiptFile, receipt);
    const savedText = readFileSync(receiptFile, "utf8");
    assert.ok(!savedText.includes(Buffer.from(chain.voter1.secretKey).toString("base64")));
    assert.equal(JSON.parse(savedText).signature, receipt.signature);

    // 4. Verify real Squads v4 Proposal account state directly in LiteSVM.
    const proposalKey = proposalPda(chain.multisig, "1");
    const rawProposal = chain.svm.getAccount(new PublicKey(proposalKey));
    assert.ok(rawProposal);
    const [decodedProposal] = multisig.accounts.Proposal.fromAccountInfo({
      owner: rawProposal.owner,
      lamports: Number(rawProposal.lamports),
      data: rawProposal.data,
      executable: false,
      rentEpoch: 0,
    });
    assert.deepEqual(
      decodedProposal.approved.map((k) => k.toBase58()),
      [chain.voter1.publicKey.toBase58()],
    );

    // 5. Second voter approves -> threshold 2 reached (Approved), time lock 60 s blocks early execute,
    //    then advancing the chain clock by 60 s lets execute settle on LiteSVM.
    const secondReceipt = await executeRehearsalApprove({
      mode: "testkit",
      endpoints: chain.endpoints,
      multisig: chain.multisig,
      proposalIndex: "1",
      signer: chain.voter2,
    });
    assert.equal(secondReceipt.proposalStatusAfter, "approved");
    assert.equal(secondReceipt.approvedAfter.length, 2);

    const engine = createLiveEngine(chain.endpoints);
    const approvedRead = await engine.read(chain.multisig, "1");
    assert.equal(approvedRead.kind, "read");
    await assert.rejects(() => engine.prepare("execute", approvedRead, chain.voter1.publicKey.toBase58()), /locked/i);

    chain.advanceClock({ slots: 150n, secs: 61n });
    const unlockedRead = await engine.read(chain.multisig, "1");
    assert.equal(unlockedRead.kind, "read");
    const preparedExec = await engine.prepare("execute", unlockedRead, chain.voter1.publicKey.toBase58());
    const verdict = checkBeforeWallet(
      preparedExec,
      chain.voter1.publicKey.toBase58(),
      {
        action: "execute",
        multisig: chain.multisig,
        index: "1",
        vaultIndex: unlockedRead.vaultIndex,
        payload: unlockedRead.payload,
      },
      unlockedRead.transactionAccount,
    );
    assert.equal(verdict.ok, true);
    if (verdict.ok) {
      const signedExec = signTransactionBytes(Buffer.from(verdict.bytes).toString("base64"), chain.voter1);
      const execSig = await engine.send(signedExec.signedB64);
      const execStatus = await engine.confirm(execSig, preparedExec.lastValidBlockHeight);
      assert.equal(execStatus.err, null);
      assert.equal(chain.svm.getAccount(chain.recipient)?.lamports, 10_000_000n);
    }
  } finally {
    rmSync(receiptDir, { recursive: true, force: true });
    await chain.close();
  }
});

test("endpoint byte mismatch fails closed in both live engine and live provider", async () => {
  const chain = await startRehearsalChain();
  try {
    chain.setSecondaryTamper(chain.multisig);
    const engine = createLiveEngine(chain.endpoints);
    const read = await engine.read(chain.multisig, "1");
    assert.equal(read.kind, "mismatch");

    const provider = createLiveProvider({
      rpcEndpoints: [chain.endpoints[0], chain.endpoints[1]],
      squadrons: [chain.multisig],
      venues: createVenueRegistry({ venues: [], readGateFile: async () => null }),
    });
    await assert.rejects(
      () => provider.read("useSquadron", { multisig: chain.multisig }, { signal: new AbortController().signal }),
      /did not match|mismatch/i,
    );
  } finally {
    await chain.close();
  }
});

test("the local RPC pair corroborates the current and expired blockhash windows", async () => {
  const chain = await startRehearsalChain();
  try {
    const rpc = new SolanaRpc([...chain.endpoints]);
    const { lastValidBlockHeight } = await rpc.getLatestBlockhash();
    const expiry = () => rpc.checkBlockhashExpiry(lastValidBlockHeight, { commitment: "confirmed" });
    assert.equal((await expiry()).state, "valid");
    chain.advanceClock({ slots: 150n, secs: 60n });
    assert.equal((await expiry()).state, "valid");
    chain.advanceClock({ slots: 1n, secs: 1n });
    assert.equal((await expiry()).state, "expired");
  } finally {
    await chain.close();
  }
});
