/**
 * End-to-end unit regression tests for the S11 signing flow controller (AND-01, AND-02, AND-06)
 * using real Squads account bytes, verifyPrepared, and real Ed25519 keypairs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, SignatureStatus, U64 } from "@opensquadron/contracts";
import { EndpointBehindError, RpcError, TransactionExpiredError } from "@opensquadron/solana";
import { multisigPda, proposalPda, transactionPda, vaultPda } from "@opensquadron/squads";
import { GENESIS_HASH, verifySigningNetwork } from "../../app/cluster.ts";
import { defaultSettings } from "../../app/settings.ts";
import { createSignEngine } from "./engine.ts";
import type { SheetAction, SignEngine, SignatureDecision, SigningRead, SigningRpc } from "./engine.ts";
import { writeClock, writeMultisig, writeProposal, writeVaultTransaction } from "./fixture/accounts.ts";
import {
  createSignFlowController,
  DEFAULT_TOMBSTONE_TTL_MS,
  OTHER_EXECUTE_EXPIRED,
  pendingExecuteStorageKey,
  pendingExecuteTombstoneStorageKey,
  pendingStorageKey,
  pendingTombstoneStorageKey,
  PendingStore,
  STORAGE_UNAVAILABLE_NOTICE,
  TRANSACTION_EXPIRED,
} from "./flow.ts";
import type { Phase, SignTransaction, WebLockManager } from "./flow.ts";
import { classifySignPageReads, CLOSED } from "./model.ts";
import { livePayloadDecoder } from "./live.ts";
import { createHash } from "node:crypto";

const A = "https://rpc.first-provider.example";
const B = "https://rpc.second-provider.example";
const SQUADS = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const SYSVAR = "Sysvar1111111111111111111111111111111111111";
const SYSTEM = "11111111111111111111111111111111";
const PERCOLATOR = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB";
const SLOT = 400_000_000;
const NOW_S = 1_796_385_600n;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

interface FixtureEnv {
  member: Keypair;
  other: Keypair;
  multisig: Address;
  index: U64;
  engine: SignEngine;
  setSend: (fn: (signedB64: string) => Promise<Sig>) => void;
  setDecide: (fn: (sig: Sig, lvbh: number) => Promise<SignatureDecision>) => void;
  setUnknownAfterFirstRead: () => void;
  setProposalState: (state: {
    status: "active" | "approved" | "executed" | "rejected" | "cancelled";
    approved?: Address[];
    rejected?: Address[];
    cancelled?: Address[];
  }, proposalIndex?: U64) => void;
  addProposal: (proposalIndex: U64) => void;
  readCalls: () => number;
  sendCalls: () => number;
  decideCalls: () => number;
}

function makeEnv(opts: { unknown?: boolean; status?: "active" | "approved"; timeLockSec?: number; threshold?: number } = {}): FixtureEnv {
  const member = Keypair.generate();
  const other = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const createKey = Keypair.generate().publicKey.toBase58();
  const multisig = multisigPda(createKey);
  const index: U64 = "1";
  const store = new Map<Address, { owner: Address; data: Uint8Array }>();

  store.set(multisig, {
    owner: SQUADS,
    data: writeMultisig({
      createKey,
      configAuthority: null,
      threshold: opts.threshold ?? 1,
      timeLockSec: opts.timeLockSec ?? 0,
      transactionIndex: 1n,
      staleTransactionIndex: 0n,
      rentCollector: null,
      bump: 255,
      members: [
        { key: member.publicKey.toBase58(), mask: 7 },
        { key: other.publicKey.toBase58(), mask: 7 },
      ],
    }),
  });
  store.set(CLOCK, { owner: SYSVAR, data: writeClock(BigInt(SLOT), NOW_S) });

  const setVaultTxFor = (proposalIndex: U64, unknown: boolean) => {
    const vault = vaultPda(multisig, 0);
    const ix = unknown
      ? {
          programId: new PublicKey(PERCOLATOR),
          data: Buffer.from(Uint8Array.from([23, 1, 4, 0, ...new Array(16).fill(0)])),
          keys: [
            { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
            { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true },
            { pubkey: new PublicKey(vault), isSigner: true, isWritable: false },
            { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false },
          ],
        }
      : {
          programId: new PublicKey(SYSTEM),
          data: Buffer.from([2, 0, 0, 0, 232, 3, 0, 0, 0, 0, 0, 0]),
          keys: [
            { pubkey: new PublicKey(vault), isSigner: true, isWritable: true },
            { pubkey: recipient, isSigner: false, isWritable: true },
          ],
        };
    const compiled = new TransactionMessage({
      payerKey: new PublicKey(vault),
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [ix],
    }).compileToV0Message();
    const message = {
      numSigners: compiled.header.numRequiredSignatures,
      numWritableSigners: compiled.header.numRequiredSignatures - compiled.header.numReadonlySignedAccounts,
      numWritableNonSigners:
        compiled.staticAccountKeys.length - compiled.header.numRequiredSignatures - compiled.header.numReadonlyUnsignedAccounts,
      accountKeys: compiled.staticAccountKeys.map((k) => k.toBase58()),
      instructions: compiled.compiledInstructions.map((c) => ({
        programIdIndex: c.programIdIndex,
        accountIndexes: [...c.accountKeyIndexes],
        data: Uint8Array.from(c.data),
      })),
      addressTableLookups: [] as { accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }[],
    };
    store.set(transactionPda(multisig, proposalIndex), {
      owner: SQUADS,
      data: writeVaultTransaction({
        multisig,
        creator: member.publicKey.toBase58(),
        index: BigInt(proposalIndex),
        bump: 255,
        vaultIndex: 0,
        vaultBump: 255,
        ephemeralSignerBumps: [],
        message,
      }),
    });
  };

  const setProposalFor = (
    proposalIndex: U64,
    override?: {
      status: "active" | "approved" | "executed" | "rejected" | "cancelled";
      approved?: Address[];
      rejected?: Address[];
      cancelled?: Address[];
    },
  ) => {
    const status = override?.status ?? opts.status ?? "active";
    store.set(proposalPda(multisig, proposalIndex), {
      owner: SQUADS,
      data: writeProposal({
        multisig,
        transactionIndex: BigInt(proposalIndex),
        status,
        timestamp: NOW_S - 60n,
        bump: 255,
        approved: override?.approved ?? (status === "approved" || status === "executed" ? [other.publicKey.toBase58()] : []),
        rejected: override?.rejected ?? [],
        cancelled: override?.cancelled ?? [],
      }),
    });
  };

  const setVaultTx = (unknown: boolean) => setVaultTxFor(index, unknown);
  setVaultTx(opts.unknown ?? false);
  setProposalFor(index);

  const infoOf = (address: Address) => {
    const raw = store.get(address);
    return raw ? { address, owner: raw.owner, lamports: "1000000", executable: false, dataB64: b64(raw.data), slot: SLOT } : null;
  };
  const rpc: SigningRpc = {
    endpoint: A,
    getAccount: async (a) => infoOf(a),
    getAccounts: async (as) => as.map(infoOf),
    readVerified: async (as) => {
      const accounts = as.map(infoOf);
      return {
        accounts,
        read: {
          match: true,
          endpoints: [A, B],
          accounts: accounts.map((info, i) => {
            const data = info ? Buffer.from(info.dataB64, "base64") : Buffer.alloc(0);
            const tagged = Buffer.concat([Buffer.from([info ? 1 : 0]), data]);
            return { address: as[i]!, dataHash: createHash("sha256").update(tagged).digest("hex"), slot: SLOT };
          }),
        },
      };
    },
    readClock: async () => ({
      clock: { slot: SLOT, epoch: 900, unixTimestamp: Number(NOW_S) },
      read: { match: true, endpoints: [A, B], slots: [SLOT, SLOT] },
    }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 500, slot: SLOT }),
    simulate: async () => ({ err: null, logs: [], unitsConsumed: 50_000, slot: SLOT }),
    send: async () => {
      throw new Error("unused");
    },
    getSignatureStatuses: async () => [],
  };

  let readCount = 0;
  let sendCount = 0;
  let decideCount = 0;
  let sendFn: (signedB64: string) => Promise<Sig> = async (signedB64) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(signedB64, "base64"));
    const sig = tx.signatures[0]!;
    return PublicKey.default.toBase58() && Buffer.from(sig).toString("hex");
  };
  let decideFn: (sig: Sig, lvbh: number) => Promise<SignatureDecision> = async (sig) => ({
    state: "confirmed",
    status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
  });

  const base = createSignEngine({ rpc, decode: livePayloadDecoder, now: () => Number(NOW_S) * 1000 });
  const engine: SignEngine = {
    read: (m, i) => {
      readCount += 1;
      return base.read(m, i);
    },
    prepare: (a, r, k) => base.prepare(a, r, k),
    send: async (signedB64) => {
      sendCount += 1;
      return sendFn(signedB64);
    },
    confirm: async (sig, lvbh) => {
      const d = await decideFn(sig, lvbh);
      if (d.state === "confirmed" || d.state === "failed") return d.status;
      if (d.state === "expired") throw new TransactionExpiredError({ signature: sig, lastValidBlockHeight: lvbh, blockHeight: lvbh + 1, endpoint: A });
      throw new Error(d.message);
    },
    decideSignature: async (sig, lvbh) => {
      decideCount += 1;
      return decideFn(sig, lvbh);
    },
  };

  return {
    member,
    other,
    multisig,
    index,
    engine,
    setSend: (fn) => {
      sendFn = fn;
    },
    setDecide: (fn) => {
      decideFn = fn;
    },
    setUnknownAfterFirstRead: () => setVaultTx(true),
    setProposalState: (state, proposalIndex = index) => setProposalFor(proposalIndex, state),
    addProposal: (proposalIndex: U64) => {
      setVaultTxFor(proposalIndex, false);
      setProposalFor(proposalIndex);
    },
    readCalls: () => readCount,
    sendCalls: () => sendCount,
    decideCalls: () => decideCount,
  };
}

function realSigner(kp: Keypair, onCall?: () => void): SignTransaction {
  return async (tx) => {
    onCall?.();
    tx.sign([kp]);
    return tx;
  };
}

test("AND-01 flow: unknown instruction blocks approve, approveAndExecute and execute with zero wallet calls, while reject and cancel succeed", async () => {
  for (const [action, status] of [
    ["approve", "active"],
    ["approveAndExecute", "active"],
    ["execute", "approved"],
  ] as const) {
    const env = makeEnv({ unknown: true, status });
    let walletCalls = 0;
    const phases: Phase[] = [];
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action,
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: (p) => phases.push(p),
    });
    await ctrl.start();
    const cur = ctrl.phase();
    assert.equal(cur.p, "blocked");
    if (cur.p === "blocked") {
      assert.equal(cur.block.kind, "unknown");
      if (cur.block.kind === "unknown") {
        assert.equal(cur.block.title, "Unknown instruction. Cannot approve or execute.");
      }
    }
    await ctrl.confirm();
    assert.equal(walletCalls, 0);
    assert.equal(env.sendCalls(), 0);
  }

  // Reject and cancel remain available on the exact same unknown-instruction proposal.
  for (const [action, status] of [
    ["reject", "active"],
    ["cancel", "approved"],
  ] as const) {
    const env = makeEnv({ unknown: true, status });
    let walletCalls = 0;
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action,
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    assert.equal(ctrl.phase().p, "ready");
    await ctrl.confirm();
    assert.equal(walletCalls, 1);
    assert.equal(env.sendCalls(), 1);
    assert.equal(ctrl.phase().p, "done");
  }
});

test("AND-01 defense in depth: if a fresh read before wallet open introduces an unknown instruction, confirm refuses with zero wallet calls", async () => {
  const env = makeEnv({ unknown: false, status: "active" });
  let clockMs = Number(NOW_S) * 1000;
  let walletCalls = 0;
  const ctrl = createSignFlowController({
    engine: env.engine,
    multisig: env.multisig,
    index: env.index,
    action: "approve",
    signer: env.member.publicKey.toBase58(),
    signTransaction: realSigner(env.member, () => walletCalls++),
    store: new PendingStore(),
    now: () => clockMs,
    onPhase: () => undefined,
  });
  await ctrl.start();
  assert.equal(ctrl.phase().p, "ready");
  // Age past FRESH_MS and mutate the transaction account to contain an unknown instruction.
  env.setUnknownAfterFirstRead();
  clockMs += 25_000;
  await ctrl.confirm();
  assert.equal(walletCalls, 0);
  assert.equal(env.sendCalls(), 0);
  const cur = ctrl.phase();
  assert.equal(cur.p, "blocked");
  if (cur.p === "blocked") assert.equal(cur.block.kind, "unknown");
});

test("AND-02 flow: bogus 0x01 signature and wrong-key signature are refused before send", async () => {
  // Case 1: 64 bytes of 0x01
  {
    const env = makeEnv();
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: async (tx) => {
        tx.signatures[0] = new Uint8Array(64).fill(1);
        return tx;
      },
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    assert.equal(ctrl.phase().p, "ready");
    await ctrl.confirm();
    assert.equal(env.sendCalls(), 0);
    const cur = ctrl.phase();
    assert.equal(cur.p, "failed");
    if (cur.p === "failed") assert.equal(cur.word, "Not sent");
  }

  // Case 2: valid Ed25519 signature made by a different keypair
  {
    const env = makeEnv();
    const intruder = Keypair.generate();
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: async (tx) => {
        const fakeTx = new VersionedTransaction(
          new TransactionMessage({
            payerKey: intruder.publicKey,
            recentBlockhash: PublicKey.default.toBase58(),
            instructions: [],
          }).compileToV0Message(),
        );
        fakeTx.sign([intruder]);
        tx.signatures[0] = fakeTx.signatures[0]!;
        return tx;
      },
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    await ctrl.confirm();
    assert.equal(env.sendCalls(), 0);
    assert.equal(ctrl.phase().p, "failed");
  }
});

test("AND-02 flow: a wallet without signTransaction (sign-and-send only) is refused for approve, approveAndExecute and execute", async () => {
  for (const [action, status] of [
    ["approve", "active"],
    ["approveAndExecute", "active"],
    ["execute", "approved"],
  ] as const) {
    const env = makeEnv({ status });
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action,
      signer: env.member.publicKey.toBase58(),
      signTransaction: undefined,
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    const cur = ctrl.phase();
    assert.equal(cur.p, "blocked");
    if (cur.p === "blocked") {
      assert.equal(cur.block.kind, "unsupportedWallet");
      if (cur.block.kind === "unsupportedWallet") {
        assert.match(cur.block.detail, /approve or execute/i);
      }
    }
    await ctrl.confirm();
    assert.equal(env.sendCalls(), 0);
  }
});

test("AND-06 flow: phase enters sending BEFORE send resolves, retry during send is ignored, and ambiguous send timeout never says Not sent or opens a second wallet request", async () => {
  const env = makeEnv();
  const store = new PendingStore();
  let walletCalls = 0;
  let releaseSend!: () => void;
  const sendStarted = new Promise<void>((resolve) => {
    env.setSend(async () => {
      resolve();
      await new Promise<void>((r) => {
        releaseSend = r;
      });
      throw new Error("HTTP read timed out");
    });
  });
  env.setDecide(async () => ({ state: "undecided", message: "Could not confirm this transaction on both endpoints yet." }));

  const phases: Phase[] = [];
  const ctrl = createSignFlowController({
    engine: env.engine,
    multisig: env.multisig,
    index: env.index,
    action: "approve",
    signer: env.member.publicKey.toBase58(),
    signTransaction: realSigner(env.member, () => walletCalls++),
    store,
    now: () => Number(NOW_S) * 1000,
    onPhase: (p) => phases.push(p),
  });
  await ctrl.start();
  const confirmPromise = ctrl.confirm();
  await sendStarted;

  // Before send returns, phase is ALREADY `sending` with the verified signature, and retry() is ignored.
  assert.equal(ctrl.phase().p, "sending");
  const sigDuringSend = ctrl.phase().p === "sending" ? (ctrl.phase() as Extract<Phase, { p: "sending" }>).signature : "";
  assert.ok(sigDuringSend.length >= 64);
  await ctrl.retry();
  assert.equal(ctrl.phase().p, "sending");
  assert.equal(walletCalls, 1);

  // Release the timed-out send: must NEVER produce "Not sent"; must enter `unsettled`.
  releaseSend();
  await confirmPromise;
  assert.equal(phases.some((p) => p.p === "failed" && p.word === "Not sent"), false);
  const unsettled = ctrl.phase();
  assert.equal(unsettled.p, "unsettled");
  if (unsettled.p === "unsettled") assert.equal(unsettled.signature, sigDuringSend);

  // Clicking "Check status" (`retry()`) re-checks both endpoints and NEVER opens a second wallet request.
  await ctrl.retry();
  assert.equal(walletCalls, 1);
  assert.equal(env.decideCalls(), 2);
  assert.equal(ctrl.phase().p, "unsettled");

  // Closing the sheet (`dispose()`) and reopening a new controller STILL refuses a second wallet request
  // and checks both endpoints until both decide it.
  ctrl.dispose();
  const reopened = createSignFlowController({
    engine: env.engine,
    multisig: env.multisig,
    index: env.index,
    action: "approve",
    signer: env.member.publicKey.toBase58(),
    signTransaction: realSigner(env.member, () => walletCalls++),
    store,
    now: () => Number(NOW_S) * 1000,
    onPhase: () => undefined,
  });
  await reopened.start();
  assert.equal(walletCalls, 1);
  assert.equal(reopened.phase().p, "unsettled");
  assert.equal(env.decideCalls(), 3);

  // Now both endpoints confirm the verified signature -> resolves to `done` without any second wallet request.
  env.setDecide(async (sig) => ({
    state: "confirmed",
    status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
  }));
  await reopened.retry();
  assert.equal(walletCalls, 1);
  const done = reopened.phase();
  assert.equal(done.p, "done");
  if (done.p === "done") assert.equal(done.signature, sigDuringSend);
});

test("AND-06 flow: closing the sheet mid-broadcast keeps the signature locked on reopen and only unlocks retry once both endpoints decide expired/failed", async () => {
  const env = makeEnv();
  const store = new PendingStore();
  let walletCalls = 0;
  let releaseDecide!: (d: SignatureDecision) => void;
  const decideStarted = new Promise<void>((resolve) => {
    env.setDecide(async () => {
      resolve();
      return new Promise<SignatureDecision>((r) => {
        releaseDecide = r;
      });
    });
  });

  const first = createSignFlowController({
    engine: env.engine,
    multisig: env.multisig,
    index: env.index,
    action: "approve",
    signer: env.member.publicKey.toBase58(),
    signTransaction: realSigner(env.member, () => walletCalls++),
    store,
    now: () => Number(NOW_S) * 1000,
    onPhase: () => undefined,
  });
  await first.start();
  const firstConfirm = first.confirm();
  await decideStarted;

  // Close sheet while dual-endpoint confirmation is still in flight.
  first.dispose();
  // Reopen sheet immediately (also test conflicting action `approveAndExecute` stays locked!).
  const second = createSignFlowController({
    engine: env.engine,
    multisig: env.multisig,
    index: env.index,
    action: "approveAndExecute",
    signer: env.member.publicKey.toBase58(),
    signTransaction: realSigner(env.member, () => walletCalls++),
    store,
    now: () => Number(NOW_S) * 1000,
    onPhase: () => undefined,
  });
  const secondStart = second.start();
  assert.equal(second.phase().p, "sending");
  assert.equal(walletCalls, 1);

  // Both endpoints decide the blockhash expired -> clears lock, reports Failed (never "Not sent"), unlocks retry.
  releaseDecide({ state: "expired" });
  await Promise.all([firstConfirm, secondStart]);
  const failed = second.phase();
  assert.equal(failed.p, "failed");
  if (failed.p === "failed") {
    assert.equal(failed.word, "Failed");
    assert.equal(failed.message, TRANSACTION_EXPIRED);
    assert.ok(failed.signature);
  }
  // Only after both endpoints decided expiry can retry reach `ready` for a new attempt.
  await second.retry();
  assert.equal(second.phase().p, "ready");
});

test("AND-06 flow: explicit preflight RpcError (-32002) reports Not sent, while AlreadyProcessed stays unsettled and checks both endpoints", async () => {
  // Explicit preflight failure (not AlreadyProcessed) -> Not sent and lock cleared.
  {
    const env = makeEnv();
    const store = new PendingStore();
    env.setSend(async () => {
      throw new RpcError(-32002, "Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1771");
    });
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member),
      store,
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    await ctrl.confirm();
    const cur = ctrl.phase();
    assert.equal(cur.p, "failed");
    if (cur.p === "failed") assert.equal(cur.word, "Not sent");
    assert.equal(env.decideCalls(), 0);
    await ctrl.retry();
    assert.equal(ctrl.phase().p, "ready");
  }

  // AlreadyProcessed preflight error -> NEVER Not sent; checks both endpoints and settles as confirmed!
  {
    const env = makeEnv();
    const store = new PendingStore();
    env.setSend(async () => {
      throw new RpcError(-32002, "Transaction simulation failed: This transaction has already been processed");
    });
    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member),
      store,
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    await ctrl.confirm();
    assert.equal(env.decideCalls(), 1);
    assert.equal(ctrl.phase().p, "done");
  }
});

test("AND-02 + AND-06 flow: an unrelated signature string returned by RPC send is ignored in favour of the verified signature", async () => {
  const env = makeEnv();
  const seenSigs: string[] = [];
  env.setSend(async () => "5".repeat(88));
  env.setDecide(async (sig) => {
    seenSigs.push(sig);
    return {
      state: "confirmed",
      status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
    };
  });
  const ctrl = createSignFlowController({
    engine: env.engine,
    multisig: env.multisig,
    index: env.index,
    action: "approve",
    signer: env.member.publicKey.toBase58(),
    signTransaction: realSigner(env.member),
    store: new PendingStore(),
    now: () => Number(NOW_S) * 1000,
    onPhase: () => undefined,
  });
  await ctrl.start();
  await ctrl.confirm();
  assert.equal(seenSigs.length, 1);
  assert.notEqual(seenSigs[0], "5".repeat(88));
  const cur = ctrl.phase();
  assert.equal(cur.p, "done");
  if (cur.p === "done") assert.equal(cur.signature, seenSigs[0]);
});

class MemoryStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

async function withWindowStorage<T>(
  localStorage: unknown,
  fn: (dispatchStorage: (key: string | null) => void) => Promise<T>,
): Promise<T> {
  const g = globalThis as { window?: unknown };
  const had = Object.prototype.hasOwnProperty.call(g, "window");
  const prev = g.window;
  const listeners = new Set<(e: { key: string | null }) => void>();
  g.window = {
    get localStorage() {
      if (typeof localStorage === "function") return (localStorage as () => unknown)();
      return localStorage;
    },
    addEventListener: (_type: string, cb: (e: { key: string | null }) => void) => listeners.add(cb),
    removeEventListener: (_type: string, cb: (e: { key: string | null }) => void) => listeners.delete(cb),
  };
  try {
    return await fn((key) => {
      for (const cb of [...listeners]) cb({ key });
    });
  } finally {
    if (had) g.window = prev;
    else delete g.window;
  }
}

test("FIX-WEBSIGN2 reload: pending submission survives page reload in browser storage and blocks a second wallet request until both endpoints decide", async () => {
  const storage = new MemoryStorage();
  await withWindowStorage(storage, async () => {
    const env = makeEnv();
    const signer = env.member.publicKey.toBase58();
    const createdAt = Number(NOW_S) * 1000;
    let walletCalls = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Could not confirm this transaction on both endpoints yet." }));

    // Session 1: sign and time out -> unsettled, persisted in browser storage scoped by squadron + member key.
    const beforeReload = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => createdAt,
      onPhase: () => undefined,
    });
    await beforeReload.start();
    assert.equal(beforeReload.phase().storageMode, "persistent");
    assert.equal(beforeReload.phase().storageNotice, undefined);
    await beforeReload.confirm();
    assert.equal(walletCalls, 1);
    const sig1 = beforeReload.phase().p === "unsettled" ? (beforeReload.phase() as Extract<Phase, { p: "unsettled" }>).signature : "";
    assert.ok(sig1.length >= 64);

    // Inspect persisted record: scoped by (multisig, signer) and stores only non-secret metadata.
    const scopedKey = pendingStorageKey(env.multisig, signer);
    const raw = storage.getItem(scopedKey);
    assert.ok(raw, "expected persisted record under scoped key");
    const records = JSON.parse(raw!) as Record<string, unknown>[];
    assert.equal(records.length, 1);
    assert.deepEqual(Object.keys(records[0]!).sort(), [
      "action",
      "createdAt",
      "index",
      "lastValidBlockHeight",
      "multisig",
      "signature",
      "signer",
      "v",
    ]);
    assert.deepEqual(records[0], {
      v: 1,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signature: sig1,
      lastValidBlockHeight: 500,
      createdAt,
    });
    beforeReload.dispose();

    // Simulate a full page reload: brand-new PendingStore + controller reading the same browser storage.
    const afterReload = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => createdAt + 5_000,
      onPhase: () => undefined,
    });
    await afterReload.start();
    // Must NOT enter ready or allow a second wallet request; must decide the persisted signature on both endpoints.
    assert.equal(afterReload.phase().p, "unsettled");
    if (afterReload.phase().p === "unsettled") {
      assert.equal((afterReload.phase() as Extract<Phase, { p: "unsettled" }>).signature, sig1);
    }
    await afterReload.confirm();
    assert.equal(walletCalls, 1);

    // Still undecided -> persisted record must NOT be cleared.
    assert.equal(storage.data.size, 1);

    // Now both endpoints confirm the original signature -> resolves to done, clears pending record, and records tombstone.
    env.setDecide(async (sig) => ({
      state: "confirmed",
      status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
    }));
    await afterReload.retry();
    assert.equal(walletCalls, 1);
    assert.equal(afterReload.phase().p, "done");
    if (afterReload.phase().p === "done") {
      assert.equal((afterReload.phase() as Extract<Phase, { p: "done" }>).signature, sig1);
    }
    assert.equal(storage.getItem(scopedKey), null);
    const confirmedTombstones = JSON.parse(storage.getItem(pendingTombstoneStorageKey(env.multisig, signer))!) as {
      signature: string;
      outcome: string;
    }[];
    assert.equal(confirmedTombstones.length, 1);
    assert.equal(confirmedTombstones[0]!.signature, sig1);
    assert.equal(confirmedTombstones[0]!.outcome, "confirmed");

    // Reload again after expiry clears and unlocks a fresh attempt.
    env.setSend(async () => {
      throw new Error("network dropped");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));
    const session2 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => createdAt + 10_000,
      onPhase: () => undefined,
    });
    await session2.start();
    await session2.confirm();
    assert.equal(walletCalls, 2);
    assert.equal(session2.phase().p, "unsettled");
    session2.dispose();

    env.setDecide(async () => ({ state: "expired" }));
    const session3 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => createdAt + 120_000,
      onPhase: () => undefined,
    });
    await session3.start();
    assert.equal(session3.phase().p, "failed");
    assert.equal(storage.getItem(scopedKey), null);
    await session3.retry();
    assert.equal(session3.phase().p, "ready");
    session3.dispose();
  });
});

test("FIX-WEBSIGN2 two tabs: a second tab already ready or opened later sees the persisted record and never opens a second wallet request", async () => {
  const storage = new MemoryStorage();
  await withWindowStorage(storage, async (dispatchStorage) => {
    const env = makeEnv();
    const signer = env.member.publicKey.toBase58();
    let walletCallsTab1 = 0;
    let walletCallsTab2 = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Pending on both endpoints." }));

    // Both tabs load the same proposal and reach `ready` before anyone signs.
    const tab1 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCallsTab1++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    const tab2 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCallsTab2++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await Promise.all([tab1.start(), tab2.start()]);
    assert.equal(tab1.phase().p, "ready");
    assert.equal(tab2.phase().p, "ready");

    // Tab 1 signs and times out -> persisted in shared storage.
    await tab1.confirm();
    assert.equal(walletCallsTab1, 1);
    assert.equal(tab1.phase().p, "unsettled");
    const sig1 = (tab1.phase() as Extract<Phase, { p: "unsettled" }>).signature;

    // Even before a storage event arrives, clicking confirm in Tab 2 reads storage and NEVER opens the wallet.
    await tab2.confirm();
    assert.equal(walletCallsTab2, 0);
    assert.equal(tab2.phase().p, "unsettled");
    assert.equal((tab2.phase() as Extract<Phase, { p: "unsettled" }>).signature, sig1);

    // Tab 4 is already in `ready` on a conflicting action; when browser `storage` event fires, it leaves `ready` automatically.
    const tab4Done = new Promise<void>((resolve) => {
      const tab4 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCallsTab2++),
        store: new PendingStore(),
        now: () => Number(NOW_S) * 1000,
        onPhase: (p) => {
          if (p.p === "unsettled") {
            tab4.dispose();
            resolve();
          }
        },
      });
      // Seed ready before Tab 1's key triggers storage event.
      const saved = storage.getItem(pendingStorageKey(env.multisig, signer))!;
      storage.removeItem(pendingStorageKey(env.multisig, signer));
      void tab4.start().then(() => {
        assert.equal(tab4.phase().p, "ready");
        storage.setItem(pendingStorageKey(env.multisig, signer), saved);
        dispatchStorage(pendingStorageKey(env.multisig, signer));
      });
    });
    await tab4Done;
    assert.equal(walletCallsTab2, 0);

    // Tab 3 opened later on a conflicting action (`approveAndExecute`) immediately sees the pending record.
    const tab3 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approveAndExecute",
      signer,
      signTransaction: realSigner(env.member, () => walletCallsTab2++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await tab3.start();
    assert.equal(walletCallsTab2, 0);
    assert.equal(tab3.phase().p, "unsettled");
    assert.equal((tab3.phase() as Extract<Phase, { p: "unsettled" }>).signature, sig1);

    // Tab 1 decides confirmed -> clears pending key and records tombstone; Tab 2 re-check sees tombstone and clears mirror.
    env.setDecide(async (sig) => ({
      state: "confirmed",
      status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
    }));
    await tab1.retry();
    assert.equal(tab1.phase().p, "done");
    assert.equal(storage.getItem(pendingStorageKey(env.multisig, signer)), null);
    assert.ok(storage.getItem(pendingTombstoneStorageKey(env.multisig, signer)));
    dispatchStorage(pendingStorageKey(env.multisig, signer));
    await tab2.retry();
    assert.equal(walletCallsTab2, 0);
    assert.equal(tab2.phase().p, "ready");

    tab1.dispose();
    tab2.dispose();
    tab3.dispose();
  });
});

test("FIX-WEBSIGN2 scoping: a pending record for one member does not block a different member on the same proposal", async () => {
  const storage = new MemoryStorage();
  await withWindowStorage(storage, async () => {
    const env = makeEnv();
    const memberA = env.member.publicKey.toBase58();
    const memberB = env.other.publicKey.toBase58();
    let walletCallsA = 0;
    let walletCallsB = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still unsettled." }));

    // Member A signs proposal #1 and stays unsettled.
    const ctrlA = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: memberA,
      signTransaction: realSigner(env.member, () => walletCallsA++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlA.start();
    await ctrlA.confirm();
    assert.equal(walletCallsA, 1);
    assert.equal(ctrlA.phase().p, "unsettled");

    // Member B opens the exact same proposal #1 -> NOT blocked by Member A's lock, can sign independently!
    const ctrlB = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlB.start();
    assert.equal(ctrlB.phase().p, "ready");
    await ctrlB.confirm();
    assert.equal(walletCallsB, 1);
    assert.equal(ctrlB.phase().p, "unsettled");

    // Both members have separate scoped keys; Member B deciding does not clear Member A's record.
    assert.ok(storage.getItem(pendingStorageKey(env.multisig, memberA)));
    assert.ok(storage.getItem(pendingStorageKey(env.multisig, memberB)));

    env.setDecide(async (sig) => ({
      state: "confirmed",
      status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
    }));
    await ctrlB.retry();
    assert.equal(ctrlB.phase().p, "done");
    assert.equal(storage.getItem(pendingStorageKey(env.multisig, memberB)), null);
    assert.ok(storage.getItem(pendingStorageKey(env.multisig, memberA)));

    ctrlA.dispose();
    ctrlB.dispose();
  });

  // Also verify approveAndExecute by Member A blocks Member B's execute and Member A's approve,
  // while leaving Member B's independent approve vote unblocked.
  await withWindowStorage(new MemoryStorage(), async () => {
    const env = makeEnv({ status: "active", timeLockSec: 0, threshold: 1 });
    const memberA = env.member.publicKey.toBase58();
    const memberB = env.other.publicKey.toBase58();
    let walletCallsA = 0;
    let walletCallsB = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));

    const ctrlA = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "approveAndExecute",
      signer: memberA,
      signTransaction: realSigner(env.member, () => walletCallsA++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlA.start();
    await ctrlA.confirm();
    assert.equal(walletCallsA, 1);
    assert.equal(ctrlA.phase().p, "unsettled");
    const sigA = (ctrlA.phase() as Extract<Phase, { p: "unsettled" }>).signature;

    // Member B opening execute sees Member A's pending approveAndExecute attributed to Member A.
    const ctrlBExec = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "execute",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlBExec.start();
    assert.equal(walletCallsB, 0);
    const bExecPhase = ctrlBExec.phase();
    assert.equal(bExecPhase.p, "unsettled");
    if (bExecPhase.p === "unsettled") {
      assert.equal(bExecPhase.signature, sigA);
      assert.equal(bExecPhase.otherSigner, memberA);
    }

    // Member B opening approve (a vote, not an execution) is not blocked by Member A's pending record.
    const ctrlBApprove = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "approve",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlBApprove.start();
    assert.equal(ctrlBApprove.phase().p, "ready");

    ctrlA.dispose();
    ctrlBExec.dispose();
    ctrlBApprove.dispose();
  });
});

test("FIX-WEBSIGN2 scoping: a pending record for one proposal does not block a different proposal for the same member", async () => {
  const storage = new MemoryStorage();
  await withWindowStorage(storage, async () => {
    const env = makeEnv();
    env.addProposal("2");
    const signer = env.member.publicKey.toBase58();
    let walletCalls1 = 0;
    let walletCalls2 = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still unsettled." }));

    // Proposal #1 becomes unsettled for Member A.
    const prop1 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCalls1++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await prop1.start();
    await prop1.confirm();
    assert.equal(walletCalls1, 1);
    assert.equal(prop1.phase().p, "unsettled");

    // Proposal #2 for the same squadron and member is NOT blocked and signs independently.
    const prop2 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "2",
      action: "approve",
      signer,
      signTransaction: realSigner(env.member, () => walletCalls2++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await prop2.start();
    assert.equal(prop2.phase().p, "ready");
    await prop2.confirm();
    assert.equal(walletCalls2, 1);
    assert.equal(prop2.phase().p, "unsettled");

    // Both records coexist under the same (multisig, signer) bucket; clearing #2 keeps #1 locked.
    const bucket = JSON.parse(storage.getItem(pendingStorageKey(env.multisig, signer))!) as { index: string }[];
    assert.deepEqual(bucket.map((r) => r.index).sort(), ["1", "2"]);

    env.setDecide(async (sig) => ({
      state: "confirmed",
      status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
    }));
    await prop2.retry();
    assert.equal(prop2.phase().p, "done");
    const remaining = JSON.parse(storage.getItem(pendingStorageKey(env.multisig, signer))!) as { index: string }[];
    assert.deepEqual(remaining.map((r) => r.index), ["1"]);

    prop1.dispose();
    prop2.dispose();
  });
});

test("FIX-WEBSIGN2 corrupt record: unparseable or malformed storage record blocks with pendingCorrupt, never silently unlocks, and allows re-check", async () => {
  const storage = new MemoryStorage();
  await withWindowStorage(storage, async () => {
    const env = makeEnv();
    const signerA = env.member.publicKey.toBase58();
    const signerB = env.other.publicKey.toBase58();
    const keyA = pendingStorageKey(env.multisig, signerA);

    const corruptPayloads = [
      "{not valid json",
      "{\"not\":\"an array\"}",
      JSON.stringify([{ v: 99, multisig: env.multisig, index: "1", action: "approve", signer: signerA, signature: "2".repeat(88), lastValidBlockHeight: 500, createdAt: 1 }]),
      JSON.stringify([{ v: 1, multisig: env.multisig, index: "1", action: "approve", signer: signerB, signature: "2".repeat(88), lastValidBlockHeight: 500, createdAt: 1 }]),
      JSON.stringify([{ v: 1, multisig: env.multisig, index: "1", action: "approve", signer: signerA, signature: "short", lastValidBlockHeight: 500, createdAt: 1 }]),
      JSON.stringify([{ v: 1, multisig: env.multisig, index: "1", action: "approve", signer: signerA, signature: "2".repeat(88), lastValidBlockHeight: -5, createdAt: 1 }]),
    ];

    for (const payload of corruptPayloads) {
      storage.setItem(keyA, payload);
      let walletCalls = 0;
      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: signerA,
        signTransaction: realSigner(env.member, () => walletCalls++),
        store: new PendingStore(),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await ctrl.start();
      const cur = ctrl.phase();
      assert.equal(cur.p, "blocked");
      if (cur.p === "blocked") {
        assert.equal(cur.block.kind, "pendingCorrupt");
      }
      // Must never silently delete/overwrite the corrupt entry or open the wallet.
      assert.equal(storage.getItem(keyA), payload);
      await ctrl.confirm();
      assert.equal(walletCalls, 0);
      // Re-checking while still corrupt stays blocked.
      await ctrl.retry();
      assert.equal(ctrl.phase().p, "blocked");
      assert.equal(storage.getItem(keyA), payload);
      ctrl.dispose();
    }

    // Corrupt record for Member A does NOT block Member B.
    const ctrlB = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: signerB,
      signTransaction: realSigner(env.other),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlB.start();
    assert.equal(ctrlB.phase().p, "ready");
    ctrlB.dispose();

    // Once storage is cleared, re-checking via retry() recovers cleanly to ready.
    const recoverCtrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: signerA,
      signTransaction: realSigner(env.member),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await recoverCtrl.start();
    assert.equal(recoverCtrl.phase().p, "blocked");
    storage.removeItem(keyA);
    await recoverCtrl.retry();
    assert.equal(recoverCtrl.phase().p, "ready");
    recoverCtrl.dispose();
  });
});

test("FIX-WEBSIGN2 private mode: unavailable or unwritable browser storage falls back to in-memory lock and says so in the state", async () => {
  // Case 1: accessing window.localStorage throws SecurityError (strict private mode / blocked storage).
  await withWindowStorage(
    () => {
      throw new Error("SecurityError: localStorage is blocked");
    },
    async () => {
      const env = makeEnv();
      const store = new PendingStore();
      let walletCalls = 0;
      env.setSend(async () => {
        throw new Error("HTTP read timed out");
      });
      env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));

      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: env.member.publicKey.toBase58(),
        signTransaction: realSigner(env.member, () => walletCalls++),
        store,
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await ctrl.start();
      assert.equal(ctrl.phase().p, "ready");
      assert.equal(ctrl.phase().storageMode, "memoryFallback");
      assert.equal(ctrl.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);

      await ctrl.confirm();
      assert.equal(walletCalls, 1);
      assert.equal(ctrl.phase().p, "unsettled");
      assert.equal(ctrl.phase().storageMode, "memoryFallback");
      assert.equal(ctrl.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);

      // In-memory lock still blocks retry and reopen in the same tab with zero additional wallet calls.
      await ctrl.retry();
      assert.equal(walletCalls, 1);
      assert.equal(ctrl.phase().p, "unsettled");
      ctrl.dispose();

      const reopened = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: env.member.publicKey.toBase58(),
        signTransaction: realSigner(env.member, () => walletCalls++),
        store,
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await reopened.start();
      assert.equal(walletCalls, 1);
      assert.equal(reopened.phase().p, "unsettled");
      assert.equal(reopened.phase().storageMode, "memoryFallback");
      assert.equal(reopened.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);
      reopened.dispose();
    },
  );

  // Case 2: getItem succeeds (returns null) while setItem throws QuotaExceededError (Safari private mode).
  const readOnlyPrivateStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => undefined,
  };
  await withWindowStorage(readOnlyPrivateStorage, async () => {
    const env = makeEnv();
    const store = new PendingStore();
    let walletCalls = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));

    const ctrl = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member, () => walletCalls++),
      store,
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrl.start();
    assert.equal(ctrl.phase().p, "ready");
    assert.equal(ctrl.phase().storageMode, "memoryFallback");
    assert.equal(ctrl.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);

    await ctrl.confirm();
    assert.equal(walletCalls, 1);
    assert.equal(ctrl.phase().p, "unsettled");
    assert.equal(ctrl.phase().storageMode, "memoryFallback");
    assert.equal(ctrl.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);

    // Still locked in memory until decided.
    await ctrl.confirm();
    assert.equal(walletCalls, 1);
    ctrl.dispose();
  });
});

function createMockWebLocks(): WebLockManager & { heldNames: () => string[] } {
  const held = new Set<string>();
  return {
    heldNames: () => [...held],
    async request<T>(
      name: string,
      options: { mode?: "exclusive" | "shared"; ifAvailable?: boolean },
      callback: (lock: { name: string } | null) => Promise<T> | T,
    ): Promise<T> {
      if (held.has(name)) {
        if (options.ifAvailable) return await callback(null);
        throw new Error(`Unexpected blocking lock request for ${name}`);
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
    async query() {
      return { held: [...held].map((name) => ({ name, mode: "exclusive" })) };
    },
  };
}

test("FIX-WEBSIGN3 F1: storage write failure aborts before wallet on pre-write failure and refuses to broadcast after wallet return until persisted or memory-only opt-in", async () => {
  // Part A: pre-write failure while persistent storage was available aborts before opening wallet,
  // and allows retry or explicit continuation in memory-only mode with the notice shown.
  {
    let failWrites = false;
    const rawStore = new MemoryStorage();
    const quotaStorage = {
      getItem: (k: string) => rawStore.getItem(k),
      setItem: (k: string, v: string) => {
        if (failWrites && k.startsWith("opensquadron.sign.pending.v1:")) {
          throw new Error("QuotaExceededError");
        }
        rawStore.setItem(k, v);
      },
      removeItem: (k: string) => rawStore.removeItem(k),
    };
    await withWindowStorage(quotaStorage, async () => {
      const env = makeEnv();
      let walletCalls = 0;
      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: env.member.publicKey.toBase58(),
        signTransaction: realSigner(env.member, () => walletCalls++),
        store: new PendingStore(),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await ctrl.start();
      assert.equal(ctrl.phase().p, "ready");
      assert.equal(ctrl.phase().storageMode, "persistent");

      failWrites = true;
      await ctrl.confirm();
      assert.equal(walletCalls, 0, "wallet must not open when pre-write persistence fails");
      assert.equal(env.sendCalls(), 0, "must not broadcast when pre-write persistence fails");
      const blocked = ctrl.phase();
      assert.equal(blocked.p, "blocked");
      if (blocked.p === "blocked") {
        assert.equal(blocked.block.kind, "pendingPersist");
        if (blocked.block.kind === "pendingPersist") {
          assert.equal(blocked.block.hasSignedTx, false);
        }
      }

      // Explicit opt-in to memory-only mode returns to ready WITH storageNotice, then signs in memory-only mode.
      await ctrl.continueMemoryOnly();
      assert.equal(ctrl.phase().p, "ready");
      assert.equal(ctrl.phase().storageMode, "memoryFallback");
      assert.equal(ctrl.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);
      await ctrl.confirm();
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 1);
      assert.equal(ctrl.phase().p, "done");
      assert.equal(ctrl.phase().storageMode, "memoryFallback");
      ctrl.dispose();
    });
  }

  // Part B: post-wallet failure keeps signed tx in memory, blocks without broadcasting across reopen,
  // and broadcasts ONLY once retrying the write succeeds (zero second wallet calls).
  {
    let failWrites = false;
    const rawStore = new MemoryStorage();
    const quotaStorage = {
      getItem: (k: string) => rawStore.getItem(k),
      setItem: (k: string, v: string) => {
        if (failWrites && k.startsWith("opensquadron.sign.pending.v1:")) {
          throw new Error("QuotaExceededError");
        }
        rawStore.setItem(k, v);
      },
      removeItem: (k: string) => rawStore.removeItem(k),
    };
    await withWindowStorage(quotaStorage, async () => {
      const env = makeEnv();
      const store = new PendingStore();
      let walletCalls = 0;
      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: env.member.publicKey.toBase58(),
        signTransaction: async (tx) => {
          walletCalls++;
          tx.sign([env.member]);
          // Storage fills up while the user is confirming in the wallet.
          failWrites = true;
          return tx;
        },
        store,
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await ctrl.start();
      await ctrl.confirm();
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 0, "must NOT broadcast when persisting verified signature fails");
      const blocked = ctrl.phase();
      assert.equal(blocked.p, "blocked");
      if (blocked.p === "blocked") {
        assert.equal(blocked.block.kind, "pendingPersist");
        if (blocked.block.kind === "pendingPersist") {
          assert.equal(blocked.block.hasSignedTx, true);
          assert.ok(blocked.block.signature && blocked.block.signature.length >= 64);
        }
      }

      // Confirm and retry while storage is still full stay blocked with zero broadcast and zero second wallet call.
      await ctrl.confirm();
      await ctrl.retry();
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 0);
      assert.equal(ctrl.phase().p, "blocked");

      // Closing and reopening in the same tab keeps the signed tx blocked without broadcasting or re-signing.
      ctrl.dispose();
      const reopened = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: env.member.publicKey.toBase58(),
        signTransaction: realSigner(env.member, () => walletCalls++),
        store,
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await reopened.start();
      assert.equal(reopened.phase().p, "blocked");
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 0);

      // Free storage and retry -> persists record and broadcasts kept signed tx without re-opening wallet.
      failWrites = false;
      await reopened.retry();
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 1);
      assert.equal(reopened.phase().p, "done");
      assert.equal(reopened.phase().storageMode, "persistent");
      reopened.dispose();
    });
  }

  // Part C: post-wallet failure with explicit continueMemoryOnly broadcasts the kept signed tx in memory-only mode.
  {
    let failWrites = false;
    const rawStore = new MemoryStorage();
    const quotaStorage = {
      getItem: (k: string) => rawStore.getItem(k),
      setItem: (k: string, v: string) => {
        if (failWrites && k.startsWith("opensquadron.sign.pending.v1:")) {
          throw new Error("QuotaExceededError");
        }
        rawStore.setItem(k, v);
      },
      removeItem: (k: string) => rawStore.removeItem(k),
    };
    await withWindowStorage(quotaStorage, async () => {
      const env = makeEnv();
      const store = new PendingStore();
      let walletCalls = 0;
      env.setSend(async () => {
        throw new Error("HTTP read timed out");
      });
      env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));
      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer: env.member.publicKey.toBase58(),
        signTransaction: async (tx) => {
          walletCalls++;
          tx.sign([env.member]);
          failWrites = true;
          return tx;
        },
        store,
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await ctrl.start();
      await ctrl.confirm();
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 0);
      assert.equal(ctrl.phase().p, "blocked");

      await ctrl.continueMemoryOnly();
      assert.equal(walletCalls, 1);
      assert.equal(env.sendCalls(), 1);
      assert.equal(ctrl.phase().p, "unsettled");
      assert.equal(ctrl.phase().storageMode, "memoryFallback");
      assert.equal(ctrl.phase().storageNotice, STORAGE_UNAVAILABLE_NOTICE);
      // In-memory lock remains active after explicit memory-only continuation.
      await ctrl.confirm();
      assert.equal(walletCalls, 1);
      ctrl.dispose();
    });
  }
});

test("FIX-WEBSIGN3 F2: two tabs racing confirm serialize via Web Locks and storage CAS fallback, and loser shows Signing in another tab", async () => {
  // Part A: Web Locks API serialization across tabs.
  {
    const storage = new MemoryStorage();
    const webLocks = createMockWebLocks();
    await withWindowStorage(storage, async () => {
      const env = makeEnv();
      const signer = env.member.publicKey.toBase58();
      env.setSend(async () => {
        throw new Error("HTTP read timed out");
      });
      env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));
      let walletCalls1 = 0;
      let walletCalls2 = 0;
      let markWallet1Open!: () => void;
      const wallet1Opened = new Promise<void>((resolve) => {
        markWallet1Open = resolve;
      });
      let releaseWallet1!: () => void;
      const wallet1Hold = new Promise<void>((resolve) => {
        releaseWallet1 = resolve;
      });

      const tab1 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: async (tx) => {
          walletCalls1++;
          markWallet1Open();
          await wallet1Hold;
          tx.sign([env.member]);
          return tx;
        },
        store: new PendingStore({ locks: webLocks }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      const tab2 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls2++),
        store: new PendingStore({ locks: webLocks }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });

      await Promise.all([tab1.start(), tab2.start()]);
      const c1 = tab1.confirm();
      await wallet1Opened;
      assert.equal(webLocks.heldNames().length, 1);

      // Tab 2 tries confirm while Tab 1 holds the Web Lock -> immediately loses and shows "Signing in another tab".
      await tab2.confirm();
      assert.equal(walletCalls1, 1);
      assert.equal(walletCalls2, 0);
      const t2Phase = tab2.phase();
      assert.equal(t2Phase.p, "blocked");
      if (t2Phase.p === "blocked") {
        assert.equal(t2Phase.block.kind, "signingInOtherTab");
        if (t2Phase.block.kind === "signingInOtherTab") {
          assert.equal(t2Phase.block.title, "Signing in another tab");
        }
      }

      // Tab 3 opening fresh while Tab 1 holds the Web Lock also sees "Signing in another tab".
      const tab3 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls2++),
        store: new PendingStore({ locks: webLocks }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      await tab3.start();
      const t3Phase = tab3.phase();
      assert.equal(t3Phase.p, "blocked");
      if (t3Phase.p === "blocked") {
        assert.equal(t3Phase.block.kind, "signingInOtherTab");
      }

      // Release Tab 1's wallet -> persists pending record, releases Web Lock, enters unsettled.
      releaseWallet1();
      await c1;
      assert.equal(webLocks.heldNames().length, 0);
      assert.equal(tab1.phase().p, "unsettled");

      // Now Tab 2 re-checks -> sees Tab 1's persisted pending record and never opens wallet.
      await tab2.retry();
      assert.equal(walletCalls2, 0);
      assert.equal(tab2.phase().p, "unsettled");

      tab1.dispose();
      tab2.dispose();
      tab3.dispose();
    });
  }

  // Part B: Storage-based compare-and-set fallback (locks: null) with random owner id and re-read after write.
  {
    const baseStorage = new MemoryStorage();
    let getCount = 0;
    const racingStorage = {
      getItem: (k: string) => {
        // Simulate a simultaneous race where both tabs initially observe null before either writes to the lock key.
        if (k.startsWith("opensquadron.sign.lock.v1:") && getCount < 2) {
          getCount++;
          return null;
        }
        return baseStorage.getItem(k);
      },
      setItem: (k: string, v: string) => baseStorage.setItem(k, v),
      removeItem: (k: string) => baseStorage.removeItem(k),
    };
    await withWindowStorage(racingStorage, async () => {
      const env = makeEnv();
      const signer = env.member.publicKey.toBase58();
      let walletCalls1 = 0;
      let walletCalls2 = 0;

      const tab1 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls1++),
        store: new PendingStore({ locks: null }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      const tab2 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls2++),
        store: new PendingStore({ locks: null }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });

      await Promise.all([tab1.start(), tab2.start()]);
      // Force both tabs to enter confirm() simultaneously and race the storage CAS write + re-read.
      await Promise.all([tab1.confirm(), tab2.confirm()]);

      assert.equal(walletCalls1 + walletCalls2, 1, "exactly one tab must win the storage CAS race and open wallet");
      const loser = walletCalls1 === 0 ? tab1 : tab2;
      const loserPhase = loser.phase();
      assert.equal(loserPhase.p, "blocked");
      if (loserPhase.p === "blocked") {
        assert.equal(loserPhase.block.kind, "signingInOtherTab");
        if (loserPhase.block.kind === "signingInOtherTab") {
          assert.equal(loserPhase.block.title, "Signing in another tab");
        }
      }
      tab1.dispose();
      tab2.dispose();
    });
  }

  // Part C: Member A and Member B racing execute on the same proposal serialize, while approve stays member-scoped.
  {
    const storage = new MemoryStorage();
    const webLocks = createMockWebLocks();
    await withWindowStorage(storage, async () => {
      const env = makeEnv({ status: "approved", timeLockSec: 0 });
      const memberA = env.member.publicKey.toBase58();
      const memberB = env.other.publicKey.toBase58();
      let walletCallsA = 0;
      let walletCallsB = 0;
      let markAOpen!: () => void;
      const aOpened = new Promise<void>((resolve) => {
        markAOpen = resolve;
      });
      let releaseA!: () => void;
      const aHold = new Promise<void>((resolve) => {
        releaseA = resolve;
      });

      const tabA = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "execute",
        signer: memberA,
        signTransaction: async (tx) => {
          walletCallsA++;
          markAOpen();
          await aHold;
          tx.sign([env.member]);
          return tx;
        },
        store: new PendingStore({ locks: webLocks }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });
      const tabB = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "execute",
        signer: memberB,
        signTransaction: realSigner(env.other, () => walletCallsB++),
        store: new PendingStore({ locks: webLocks }),
        now: () => Number(NOW_S) * 1000,
        onPhase: () => undefined,
      });

      await Promise.all([tabA.start(), tabB.start()]);
      const cA = tabA.confirm();
      await aOpened;
      await tabB.confirm();
      assert.equal(walletCallsA, 1);
      assert.equal(walletCallsB, 0);
      const tBPhase = tabB.phase();
      assert.equal(tBPhase.p, "blocked");
      if (tBPhase.p === "blocked") {
        assert.equal(tBPhase.block.kind, "signingInOtherTab");
      }
      releaseA();
      await cA;
      tabA.dispose();
      tabB.dispose();
    });
  }
});

test("FIX-WEBSIGN3 F3: execute pending lock is scoped by squadron and proposal so member B sees member A unsettled execute as theirs", async () => {
  const storage = new MemoryStorage();
  await withWindowStorage(storage, async () => {
    const env = makeEnv({ status: "approved", timeLockSec: 0 });
    env.addProposal("2");
    const memberA = env.member.publicKey.toBase58();
    const memberB = env.other.publicKey.toBase58();
    let walletCallsA = 0;
    let walletCallsB = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));

    const ctrlA = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "execute",
      signer: memberA,
      signTransaction: realSigner(env.member, () => walletCallsA++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlA.start();
    assert.equal(ctrlA.phase().p, "ready");
    await ctrlA.confirm();
    assert.equal(walletCallsA, 1);
    assert.equal(ctrlA.phase().p, "unsettled");
    const sigA = (ctrlA.phase() as Extract<Phase, { p: "unsettled" }>).signature;

    // Stored under proposal-scoped execute key, NOT signer-scoped vote key.
    assert.ok(storage.getItem(pendingExecuteStorageKey(env.multisig, "1")));
    assert.equal(storage.getItem(pendingStorageKey(env.multisig, memberA)), null);

    // Member B opens execute on proposal #1: sees Member A's unsettled execute attributed to Member A.
    const ctrlB = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "execute",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlB.start();
    assert.equal(walletCallsB, 0);
    const bPhase = ctrlB.phase();
    assert.equal(bPhase.p, "unsettled");
    if (bPhase.p === "unsettled") {
      assert.equal(bPhase.signature, sigA);
      assert.equal(bPhase.otherSigner, memberA);
      assert.match(bPhase.message, /another member/i);
    }
    await ctrlB.confirm();
    assert.equal(walletCallsB, 0);

    // Proposal #2 execute for Member B is NOT blocked by Proposal #1's execute lock.
    const ctrlB2 = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "2",
      action: "execute",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlB2.start();
    assert.equal(ctrlB2.phase().p, "ready");
    ctrlB2.dispose();

    // When Member A's execute confirms while Member B checks status, Member B sees Executed (closed) + tombstone recorded.
    env.setDecide(async (sig) => ({
      state: "confirmed",
      status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
    }));
    await ctrlB.retry();
    const bConfirmed = ctrlB.phase();
    assert.equal(bConfirmed.p, "blocked");
    if (bConfirmed.p === "blocked") {
      assert.deepEqual(bConfirmed.block, { kind: "closed", text: CLOSED.executed });
    }
    assert.equal(storage.getItem(pendingExecuteStorageKey(env.multisig, "1")), null);
    assert.ok(storage.getItem(pendingExecuteTombstoneStorageKey(env.multisig, "1")));

    // Also verify when Member A's execute expires, Member B sees OTHER_EXECUTE_EXPIRED and can retry to execute.
    env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));
    await ctrlA.retry();
    assert.equal(ctrlA.phase().p, "ready");
    await ctrlA.confirm();
    assert.equal(ctrlA.phase().p, "unsettled");
    env.setDecide(async () => ({ state: "expired" }));
    await ctrlB.retry();
    const bExpired = ctrlB.phase();
    assert.equal(bExpired.p, "failed");
    if (bExpired.p === "failed") {
      assert.equal(bExpired.message, OTHER_EXECUTE_EXPIRED);
      assert.equal(bExpired.otherSigner, memberA);
    }
    await ctrlB.retry();
    assert.equal(ctrlB.phase().p, "ready");

    ctrlA.dispose();
    ctrlB.dispose();
  });

  // Also verify approveAndExecute by Member A blocks Member B's execute and Member A's approve,
  // while leaving Member B's independent approve vote unblocked.
  await withWindowStorage(new MemoryStorage(), async () => {
    const env = makeEnv({ status: "active", timeLockSec: 0, threshold: 1 });
    const memberA = env.member.publicKey.toBase58();
    const memberB = env.other.publicKey.toBase58();
    let walletCallsA = 0;
    let walletCallsB = 0;
    env.setSend(async () => {
      throw new Error("HTTP read timed out");
    });
    env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));

    const ctrlA = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "approveAndExecute",
      signer: memberA,
      signTransaction: realSigner(env.member, () => walletCallsA++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlA.start();
    await ctrlA.confirm();
    assert.equal(walletCallsA, 1);
    assert.equal(ctrlA.phase().p, "unsettled");
    const sigA = (ctrlA.phase() as Extract<Phase, { p: "unsettled" }>).signature;

    // Member B opening execute sees Member A's pending approveAndExecute attributed to Member A.
    const ctrlBExec = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "execute",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlBExec.start();
    assert.equal(walletCallsB, 0);
    const bExecPhase = ctrlBExec.phase();
    assert.equal(bExecPhase.p, "unsettled");
    if (bExecPhase.p === "unsettled") {
      assert.equal(bExecPhase.signature, sigA);
      assert.equal(bExecPhase.otherSigner, memberA);
    }

    // Member B opening approve (a vote, not an execution) is not blocked by Member A's pending record.
    const ctrlBApprove = createSignFlowController({
      engine: env.engine,
      multisig: env.multisig,
      index: "1",
      action: "approve",
      signer: memberB,
      signTransaction: realSigner(env.other, () => walletCallsB++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlBApprove.start();
    assert.equal(ctrlBApprove.phase().p, "ready");

    ctrlA.dispose();
    ctrlBExec.dispose();
    ctrlBApprove.dispose();
  });
});

test("FIX-WEBSIGN3 F4: deleted storage key without tombstone keeps lock and re-checks both endpoints, tombstones settle and prune, and confirm always re-reads chain before wallet", async () => {
  // Part A: unexplained storage key deletion (without tombstone) keeps lock and re-checks both endpoints.
  {
    const storage = new MemoryStorage();
    await withWindowStorage(storage, async () => {
      const env = makeEnv();
      const signer = env.member.publicKey.toBase58();
      let clockMs = Number(NOW_S) * 1000;
      let walletCalls = 0;
      env.setSend(async () => {
        throw new Error("HTTP read timed out");
      });
      env.setDecide(async () => ({ state: "undecided", message: "Still checking." }));

      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls++),
        store: new PendingStore(),
        now: () => clockMs,
        onPhase: () => undefined,
      });
      await ctrl.start();
      await ctrl.confirm();
      assert.equal(walletCalls, 1);
      assert.equal(ctrl.phase().p, "unsettled");
      assert.equal(env.decideCalls(), 1);
      const sig1 = (ctrl.phase() as Extract<Phase, { p: "unsettled" }>).signature;

      // Delete the persisted pending key directly (no settlement tombstone!).
      storage.removeItem(pendingStorageKey(env.multisig, signer));

      // Retrying / confirming must NOT drop the lock or open a second wallet; must re-check both endpoints.
      await ctrl.retry();
      assert.equal(ctrl.phase().p, "unsettled");
      assert.equal(env.decideCalls(), 2);
      await ctrl.confirm();
      assert.equal(walletCalls, 1, "must never open a second wallet after unexplained storage key deletion");
      assert.equal(env.decideCalls(), 3);

      // A corrupt tombstone bucket is also never accepted as settlement.
      storage.removeItem(pendingStorageKey(env.multisig, signer));
      storage.setItem(pendingTombstoneStorageKey(env.multisig, signer), "{corrupt");
      await ctrl.retry();
      assert.equal(ctrl.phase().p, "unsettled");
      assert.equal(env.decideCalls(), 4);

      // Clear corrupt tombstone; another tab settles legitimately with a tombstone -> Tab 1 accepts settlement.
      storage.removeItem(pendingTombstoneStorageKey(env.multisig, signer));
      const tab2 = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls++),
        store: new PendingStore(),
        now: () => clockMs,
        onPhase: () => undefined,
      });
      env.setDecide(async (sig) => ({
        state: "confirmed",
        status: { signature: sig, slot: SLOT, confirmationStatus: "confirmed", err: null },
      }));
      await tab2.start();
      assert.equal(tab2.phase().p, "done");
      const rawTombstone = storage.getItem(pendingTombstoneStorageKey(env.multisig, signer));
      assert.ok(rawTombstone);
      const tombstones = JSON.parse(rawTombstone!) as { signature: string; outcome: string; settledAt: number }[];
      assert.equal(tombstones[0]!.signature, sig1);
      assert.equal(tombstones[0]!.outcome, "confirmed");
      assert.equal(tombstones[0]!.settledAt, clockMs);

      // Tab 1 sees explicit tombstone -> drops stale local mirror cleanly without opening wallet.
      await ctrl.retry();
      assert.equal(walletCalls, 1);
      assert.equal(ctrl.phase().p, "ready");

      // Advance clock past tombstone TTL -> tombstone is pruned cleanly.
      clockMs += DEFAULT_TOMBSTONE_TTL_MS + 1;
      await ctrl.retry();
      assert.equal(storage.getItem(pendingTombstoneStorageKey(env.multisig, signer)), null);

      ctrl.dispose();
      tab2.dispose();
    });
  }

  // Part B: before ANY wallet request (even within FRESH_MS), confirm re-reads proposal from both endpoints
  // and refuses when chain already shows this member's approval or proposal execution.
  {
    // Approve when chain already shows this member's approval within FRESH_MS.
    const storage = new MemoryStorage();
    await withWindowStorage(storage, async () => {
      const env = makeEnv({ threshold: 2, status: "active" });
      const signer = env.member.publicKey.toBase58();
      let walletCalls = 0;
      const clockMs = Number(NOW_S) * 1000;
      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "approve",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls++),
        store: new PendingStore(),
        now: () => clockMs,
        onPhase: () => undefined,
      });
      await ctrl.start();
      assert.equal(ctrl.phase().p, "ready");
      const readsAfterStart = env.readCalls();

      // Within FRESH_MS (0 ms elapsed!), chain now shows this member's approval already landed.
      env.setProposalState({ status: "active", approved: [signer] });
      await ctrl.confirm();
      assert.ok(env.readCalls() > readsAfterStart, "must re-read proposal from both endpoints before opening wallet");
      assert.equal(walletCalls, 0, "must refuse before wallet open when approval already landed on chain");
      assert.equal(env.sendCalls(), 0);
      const cur = ctrl.phase();
      assert.equal(cur.p, "blocked");
      if (cur.p === "blocked") {
        assert.equal(cur.block.kind, "closed");
      }
      ctrl.dispose();
    });

    // Execute when chain already shows execution within FRESH_MS.
    await withWindowStorage(new MemoryStorage(), async () => {
      const env = makeEnv({ status: "approved", timeLockSec: 0 });
      const signer = env.member.publicKey.toBase58();
      let walletCalls = 0;
      const clockMs = Number(NOW_S) * 1000;
      const ctrl = createSignFlowController({
        engine: env.engine,
        multisig: env.multisig,
        index: env.index,
        action: "execute",
        signer,
        signTransaction: realSigner(env.member, () => walletCalls++),
        store: new PendingStore(),
        now: () => clockMs,
        onPhase: () => undefined,
      });
      await ctrl.start();
      assert.equal(ctrl.phase().p, "ready");
      const readsAfterStart = env.readCalls();

      // Within FRESH_MS (0 ms elapsed!), another member executed the proposal on-chain.
      env.setProposalState({ status: "executed" });
      await ctrl.confirm();
      assert.ok(env.readCalls() > readsAfterStart);
      assert.equal(walletCalls, 0, "must refuse before wallet open when execution already landed on chain");
      assert.equal(env.sendCalls(), 0);
      const cur = ctrl.phase();
      assert.equal(cur.p, "blocked");
      if (cur.p === "blocked") {
        assert.deepEqual(cur.block, { kind: "closed", text: CLOSED.executed });
      }
      ctrl.dispose();
    });
  }
});

test("FIX-SEND flow: re-sends identical bytes without re-signing, hides resend errors, handles dual-endpoint round 1, and resolves Sending to expired", async () => {
  const makeStubReader = (ep: string, getStatus: (sig: Sig) => SignatureStatus | null) => ({
    endpoint: ep,
    getAccount: async () => null,
    getAccounts: async () => [],
    readVerified: async () => ({ accounts: [], read: { match: true, endpoints: [A, B] as [string, string], accounts: [] } }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 500, slot: SLOT }),
    simulate: async () => ({ err: null, logs: [], unitsConsumed: 50_000, slot: SLOT }),
    send: async () => { throw new Error("unused"); },
    getSignatureStatuses: async (sigs: Sig[]) => [getStatus(sigs[0]!)],
  });
  const makeDummyRpc = (): SigningRpc => ({
    endpoint: A,
    getAccount: async () => null,
    getAccounts: async () => [],
    readVerified: async () => ({ accounts: [], read: { match: true, endpoints: [A, B] as [string, string], accounts: [] } }),
    readClock: async () => ({ clock: { slot: SLOT, epoch: 900, unixTimestamp: Number(NOW_S) }, read: { match: true, endpoints: [A, B] as [string, string], slots: [SLOT, SLOT] } }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 500, slot: SLOT }),
    simulate: async () => ({ err: null, logs: [], unitsConsumed: 50_000, slot: SLOT }),
    send: async () => { throw new Error("unused"); },
    getSignatureStatuses: async () => [null],
  });

  // Case 1: dropped first send -> resend #2 errors (ignored, not shown) -> resend #3 confirms; wallet signed once.
  {
    const env = makeEnv();
    const sentPrimary: string[] = [];
    const sentSecondary: string[] = [];
    let primaryAttempt = 0;
    let walletCalls = 0;
    let landed = false;

    const baseEngine = createSignEngine({
      rpc: makeDummyRpc(),
      decode: livePayloadDecoder,
      readers: [
        makeStubReader(A, (s) => (landed ? { signature: s, slot: SLOT, confirmationStatus: "confirmed", err: null } : null)),
        makeStubReader(B, (s) => (landed ? { signature: s, slot: SLOT, confirmationStatus: "confirmed", err: null } : null)),
      ],
      checkBlockhashExpiry: async () => ({
        state: "valid",
        blockHeight: 450,
        heights: [450, 450],
        slots: [SLOT, SLOT],
        endpoints: [A, B],
      }),
      send: async (signedB64) => {
        primaryAttempt += 1;
        sentPrimary.push(signedB64);
        if (primaryAttempt === 2) throw new Error("RESEND_TRANSIENT_ERR_HIDDEN");
        if (primaryAttempt >= 3) landed = true;
        return "7".repeat(88);
      },
      sendSecondary: async (signedB64) => {
        sentSecondary.push(signedB64);
        throw new RpcError(-32601, "Method not allowed");
      },
      resendIntervalMs: 12,
      pollIntervalMs: 8,
      expiryPollIntervalMs: 16,
      confirmTimeoutMs: 400,
    });

    const combinedEngine: SignEngine = {
      read: (m, i) => env.engine.read(m, i),
      prepare: (a, r, k) => env.engine.prepare(a, r, k),
      send: (b) => baseEngine.send(b),
      confirm: (s, l) => baseEngine.confirm(s, l),
      decideSignature: (s, l, o) => baseEngine.decideSignature!(s, l, o),
    };

    const phases: Phase[] = [];
    const ctrl = createSignFlowController({
      engine: combinedEngine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: (p) => phases.push(p),
    });

    await ctrl.start();
    await ctrl.confirm();
    assert.equal(walletCalls, 1, "must never re-sign");
    assert.equal(ctrl.phase().p, "done");
    assert.ok(sentPrimary.length >= 3, `expected >= 3 primary sends, got ${sentPrimary.length}`);
    assert.equal(sentSecondary.length, 1, "secondary returning -32601 is only tried once");
    assert.ok(sentPrimary.every((b) => b === sentPrimary[0]), "every re-send must carry identical signed bytes");
    assert.equal(
      phases.some((p) => "message" in p && p.message.includes("RESEND_TRANSIENT_ERR_HIDDEN")),
      false,
      "re-send error must not be shown in sheet state",
    );
  }

  // Case 2: dropped tx never lands -> after both endpoints pass lastValidBlockHeight, Sending resolves to existing expired state.
  {
    const env = makeEnv();
    const sentBytes: string[] = [];
    let walletCalls = 0;
    let polls = 0;

    const baseEngine = createSignEngine({
      rpc: makeDummyRpc(),
      decode: livePayloadDecoder,
      readers: [
        makeStubReader(A, () => { polls += 1; return null; }),
        makeStubReader(B, () => { polls += 1; return null; }),
      ],
      checkBlockhashExpiry: async (lvbh) => (
        polls >= 6
          ? { state: "expired", blockHeight: lvbh + 1, heights: [lvbh + 1, lvbh + 2], slots: [SLOT, SLOT + 1], endpoints: [A, B] }
          : { state: "valid", blockHeight: lvbh - 5, heights: [lvbh - 5, lvbh - 5], slots: [SLOT, SLOT], endpoints: [A, B] }
      ),
      send: async (signedB64) => {
        sentBytes.push(signedB64);
        return "8".repeat(88);
      },
      resendIntervalMs: 12,
      pollIntervalMs: 8,
      expiryPollIntervalMs: 16,
      confirmTimeoutMs: 500,
    });

    const combinedEngine: SignEngine = {
      read: (m, i) => env.engine.read(m, i),
      prepare: (a, r, k) => env.engine.prepare(a, r, k),
      send: (b) => baseEngine.send(b),
      confirm: (s, l) => baseEngine.confirm(s, l),
      decideSignature: (s, l, o) => baseEngine.decideSignature!(s, l, o),
    };

    const ctrl = createSignFlowController({
      engine: combinedEngine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member, () => walletCalls++),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });

    await ctrl.start();
    await ctrl.confirm();
    assert.equal(walletCalls, 1);
    assert.ok(sentBytes.length >= 2, `expected re-sends before expiry, got ${sentBytes.length}`);
    assert.ok(sentBytes.every((b) => b === sentBytes[0]));
    const phase = ctrl.phase();
    assert.equal(phase.p, "failed");
    if (phase.p === "failed") {
      assert.equal(phase.word, "Failed");
      assert.equal(phase.message, TRANSACTION_EXPIRED);
      assert.ok(phase.signature);
    }
    await ctrl.retry();
    assert.equal(ctrl.phase().p, "ready");
  }

  // Case 3: round 1 all-fail definite refusal -> Not sent; round 1 primary refusal + secondary accept -> done.
  {
    const env = makeEnv();
    const baseFail = createSignEngine({
      rpc: makeDummyRpc(),
      decode: livePayloadDecoder,
      send: async () => { throw new RpcError(-32002, "Transaction simulation failed: custom error"); },
      sendSecondary: async () => { throw new RpcError(-32601, "Method not allowed"); },
    });
    const engineFail: SignEngine = {
      read: (m, i) => env.engine.read(m, i),
      prepare: (a, r, k) => env.engine.prepare(a, r, k),
      send: (b) => baseFail.send(b),
      confirm: (s, l) => baseFail.confirm(s, l),
      decideSignature: (s, l, o) => baseFail.decideSignature!(s, l, o),
    };
    const ctrlFail = createSignFlowController({
      engine: engineFail,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlFail.start();
    await ctrlFail.confirm();
    const pFail = ctrlFail.phase();
    assert.equal(pFail.p, "failed");
    if (pFail.p === "failed") assert.equal(pFail.word, "Not sent");

    const baseHalf = createSignEngine({
      rpc: makeDummyRpc(),
      decode: livePayloadDecoder,
      readers: [
        makeStubReader(A, (s) => ({ signature: s, slot: SLOT, confirmationStatus: "confirmed", err: null })),
        makeStubReader(B, (s) => ({ signature: s, slot: SLOT, confirmationStatus: "confirmed", err: null })),
      ],
      checkBlockhashExpiry: async () => ({ state: "valid", blockHeight: 450, heights: [450, 450], slots: [SLOT, SLOT], endpoints: [A, B] }),
      send: async () => { throw new RpcError(-32002, "Transaction simulation failed: transient"); },
      sendSecondary: async () => "9".repeat(88),
      pollIntervalMs: 8,
    });
    const engineHalf: SignEngine = {
      read: (m, i) => env.engine.read(m, i),
      prepare: (a, r, k) => env.engine.prepare(a, r, k),
      send: (b) => baseHalf.send(b),
      confirm: (s, l) => baseHalf.confirm(s, l),
      decideSignature: (s, l, o) => baseHalf.decideSignature!(s, l, o),
    };
    const ctrlHalf = createSignFlowController({
      engine: engineHalf,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      onPhase: () => undefined,
    });
    await ctrlHalf.start();
    await ctrlHalf.confirm();
    assert.equal(ctrlHalf.phase().p, "done");
  }
});

test("FIX-SLOT: S11 initial check and post-landing approve/execute refresh auto-recheck when second endpoint is behind", async () => {
  const behindErr = new EndpointBehindError({
    endpoint: "https://solana-rpc.publicnode.com/",
    minContextSlot: SLOT + 5,
    observedSlot: SLOT + 1,
    slotsBehind: 4,
    attempts: 4,
    elapsedMs: 6_800,
  });

  // 1. Initial check hitting EndpointBehindError stays in checking and auto-rechecks into ready (never error).
  {
    const env = makeEnv({ threshold: 2 });
    let failCount = 0;
    const seen: Phase["p"][] = [];
    const flakyEngine: SignEngine = {
      ...env.engine,
      read: async (m, i) => {
        if (failCount++ < 2) throw behindErr;
        return env.engine.read(m, i);
      },
    };
    const ctrl = createSignFlowController({
      engine: flakyEngine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: env.member.publicKey.toBase58(),
      signTransaction: realSigner(env.member),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      behindRecheckDelaysMs: [5, 5, 5],
      onPhase: (p) => void seen.push(p.p),
    });
    await ctrl.start();
    assert.equal(ctrl.phase().p, "checking");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ctrl.phase().p, "ready");
    assert.ok(!seen.includes("error"), `Expected no error phase while behind, saw ${seen.join(",")}`);
    ctrl.dispose();
  }

  // 2. Post-landing approve refresh hitting EndpointBehindError marks refreshing, retries, updates approval count, and re-invokes onSettled.
  {
    const env = makeEnv({ threshold: 2, timeLockSec: 60 });
    const memberKey = env.member.publicKey.toBase58();
    const otherKey = env.other.publicKey.toBase58();
    env.setProposalState({ status: "active", approved: [otherKey] });
    let postLandingCalls = 0;
    let settled = false;
    let onSettledCalls = 0;
    const postEngine: SignEngine = {
      ...env.engine,
      read: async (m, i) => {
        if (settled) {
          postLandingCalls++;
          if (postLandingCalls === 1) throw behindErr;
          // A confirmed-slot read can still lack our vote. Wait for the observed tally.
          if (postLandingCalls >= 3) env.setProposalState({ status: "approved", approved: [otherKey, memberKey] });
          const r = await env.engine.read(m, i);
          return r.kind === "read" ? { ...r, slot: SLOT + 5 } : r;
        }
        return env.engine.read(m, i);
      },
      send: async () => "4".repeat(88),
      decideSignature: async (sig) => {
        settled = true;
        return { state: "confirmed", status: { signature: sig, slot: SLOT + 5, confirmationStatus: "confirmed", err: null } };
      },
    };
    const ctrl = createSignFlowController({
      engine: postEngine,
      multisig: env.multisig,
      index: env.index,
      action: "approve",
      signer: memberKey,
      signTransaction: realSigner(env.member),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      postLandingDelaysMs: [5, 5],
      onSettled: () => void (onSettledCalls += 1),
      onPhase: () => undefined,
    });
    await ctrl.start();
    assert.equal(ctrl.phase().p, "ready");
    await ctrl.confirm();
    const immediate = ctrl.phase();
    assert.equal(immediate.p, "done");
    if (immediate.p === "done") {
      assert.equal(immediate.refreshing, true);
      assert.equal(immediate.after, undefined);
    }
    await new Promise((r) => setTimeout(r, 60));
    const afterRefresh = ctrl.phase();
    assert.equal(afterRefresh.p, "done");
    if (afterRefresh.p === "done") {
      assert.equal(afterRefresh.refreshing, false);
      assert.equal(afterRefresh.after?.approved.length, 2);
      assert.equal(afterRefresh.after?.status, "approved");
    }
    assert.ok(onSettledCalls >= 2, `Expected onSettled to refresh page again after catch-up, got ${onSettledCalls}`);
    ctrl.dispose();
  }

  // 3. Post-landing execute refresh returning a pre-landing slot (< confirmed slot) retries until executed state arrives.
  {
    const env = makeEnv({ status: "approved", threshold: 1, timeLockSec: 0 });
    const memberKey = env.member.publicKey.toBase58();
    let postLandingCalls = 0;
    let settled = false;
    const execEngine: SignEngine = {
      ...env.engine,
      read: async (m, i) => {
        if (settled) {
          postLandingCalls++;
          if (postLandingCalls === 1) {
            // Both endpoints returned a pre-landing slot before execute took effect.
            const stale = await env.engine.read(m, i);
            return stale.kind === "read" ? { ...stale, slot: SLOT } : stale;
          }
          env.setProposalState({ status: "executed", approved: [memberKey] });
          const fresh = await env.engine.read(m, i);
          return fresh.kind === "read" ? { ...fresh, slot: SLOT + 10 } : fresh;
        }
        return env.engine.read(m, i);
      },
      send: async () => "5".repeat(88),
      decideSignature: async (sig) => {
        settled = true;
        return { state: "confirmed", status: { signature: sig, slot: SLOT + 10, confirmationStatus: "confirmed", err: null } };
      },
    };
    const ctrl = createSignFlowController({
      engine: execEngine,
      multisig: env.multisig,
      index: env.index,
      action: "execute",
      signer: memberKey,
      signTransaction: realSigner(env.member),
      store: new PendingStore(),
      now: () => Number(NOW_S) * 1000,
      postLandingDelaysMs: [5, 5],
      onPhase: () => undefined,
    });
    await ctrl.start();
    await ctrl.confirm();
    await new Promise((r) => setTimeout(r, 60));
    const phase = ctrl.phase();
    assert.equal(phase.p, "done");
    if (phase.p === "done") {
      assert.equal(phase.refreshing, false);
      assert.equal(phase.after?.status, "executed");
    }
    assert.equal(postLandingCalls, 2);
    ctrl.dispose();
  }

  // 4. SignPage keeps the sheet mounted (stale + autoRecheck) on post-landing EndpointBehindError instead of unmounting to sign-error.
  assert.deepEqual(
    classifySignPageReads({ hasProposal: true, hasSquadron: true, proposalError: behindErr, squadronError: null }),
    { kind: "stale", autoRecheck: true, proposalBehind: true, squadronBehind: false },
  );
  assert.deepEqual(
    classifySignPageReads({ hasProposal: false, hasSquadron: false, proposalError: behindErr, squadronError: null }),
    { kind: "loading", autoRecheck: true, proposalBehind: true, squadronBehind: false },
  );
  assert.deepEqual(
    classifySignPageReads({ hasProposal: false, hasSquadron: false, proposalError: new Error("down"), squadronError: null }),
    { kind: "error", autoRecheck: false, proposalBehind: false, squadronBehind: false },
  );
});

for (const [action, field] of [["approve", "approved"], ["reject", "rejected"], ["cancel", "cancelled"]] as const) {
  for (const elapsed of [1_000, 25_000]) {
    test(`WEB-07: concurrent ${action} changes the displayed outcome at ${elapsed}ms and requires another hold`, async () => {
      const status = action === "cancel" ? "approved" : "active";
      const env = makeEnv({ status, threshold: action === "reject" ? 1 : 2 });
      const signer = env.member.publicKey.toBase58();
      const other = env.other.publicKey.toBase58();
      const approved = action === "cancel" ? [signer, other] : [];
      env.setProposalState({ status, approved });
      let clockMs = Number(NOW_S) * 1000;
      let calls = 0;
      const ctrl = createSignFlowController({
        engine: env.engine, multisig: env.multisig, index: env.index, action, signer,
        signTransaction: realSigner(env.member, () => calls++),
        store: new PendingStore(), now: () => clockMs, onPhase: () => undefined,
      });
      await ctrl.start();
      assert.equal(ctrl.phase().p, "ready");
      env.setProposalState({ status, approved, [field]: [other] });
      clockMs += elapsed;
      await ctrl.confirm();
      assert.equal(calls, 0);
      assert.equal(env.sendCalls(), 0);
      const updated = ctrl.phase();
      assert.equal(updated.p, "ready");
      if (updated.p === "ready") {
        assert.equal(updated.changed, true);
        assert.deepEqual(updated.read[field], [other]);
      }
      await ctrl.confirm();
      assert.equal(calls, 1);
      assert.equal(env.sendCalls(), 1);
    });
  }
}

test("a late price warning after re-reading the chain returns to review without any wallet request", async () => {
  const env = makeEnv();
  let calls = 0;
  let checked = false;
  const ctrl = createSignFlowController({
    engine: env.engine, multisig: env.multisig, index: env.index, action: "approve",
    signer: env.member.publicKey.toBase58(), signTransaction: realSigner(env.member, () => calls++),
    beforeWallet: () => { checked = true; return false; },
    store: new PendingStore(), now: () => Number(NOW_S) * 1000,
    onPhase: () => {},
  });
  await ctrl.start();
  const before = env.readCalls();
  await ctrl.confirm();
  assert.ok(checked && env.readCalls() > before);
  const phase = ctrl.phase();
  assert.ok(phase.p === "ready" && phase.priceChanged);
  assert.equal(calls, 0);
  assert.equal(env.sendCalls(), 0);
  ctrl.dispose();
});

for (const action of ["cancel", "reject"] as const) {
  test(`${action} outcome changes while the wallet is open. No broadcast or pending entry`, async () => {
    const status = action === "cancel" ? "approved" : "active";
    const env = makeEnv({ status, threshold: action === "reject" ? 1 : 2 });
    const signer = env.member.publicKey.toBase58();
    const other = env.other.publicKey.toBase58();
    const approved = action === "cancel" ? [signer, other] : [];
    env.setProposalState({ status, approved });
    const store = new PendingStore();
    const now = () => Number(NOW_S) * 1000;
    let calls = 0;
    const ctrl = createSignFlowController({
      engine: env.engine, multisig: env.multisig, index: env.index, action, signer,
      signTransaction: realSigner(env.member, () => {
        calls++;
        env.setProposalState({ status, approved, [action === "cancel" ? "cancelled" : "rejected"]: [other] });
      }),
      store, now, onPhase: () => undefined,
    });
    await ctrl.start();
    assert.equal(ctrl.phase().p, "ready");
    await ctrl.confirm();
    assert.equal(calls, 1);
    assert.equal(env.sendCalls(), 0);
    assert.equal(ctrl.phase().p, "failed");
    assert.notEqual(store.lookup(env.multisig, env.index, action, signer, now()).status, "found");
    ctrl.dispose();
  });
}

for (const stop of ["release", "storage"] as const) {
  test("a retired approval cannot leave a sendable response after " + stop, async () => {
    const storage = new MemoryStorage();
    const save = storage.setItem.bind(storage);
    let prompted = false;
    let current = true;
    storage.setItem = (key, value) => {
      if (prompted && key.startsWith("opensquadron.sign.pending.v1:")) {
        if (stop === "storage") throw new Error("QuotaExceededError");
        // The lock is about to return to the caller. The signature has not been sent.
        current = false;
      }
      save(key, value);
    };
    await withWindowStorage(storage, async () => {
      const env = makeEnv();
      const store = new PendingStore();
      const now = () => Number(NOW_S) * 1000;
      const signer = env.member.publicKey.toBase58();
      const ctrl = createSignFlowController({
        engine: env.engine, multisig: env.multisig, index: env.index, action: "approve", signer,
        signTransaction: realSigner(env.member, () => { prompted = true; }),
        reviewCurrent: () => current, store, now, onPhase: () => undefined,
      });
      await ctrl.start();
      await ctrl.confirm();
      assert.equal(prompted, true);
      const phase = ctrl.phase();
      assert.ok(stop === "storage"
        ? phase.p === "blocked" && phase.block.kind === "pendingPersist" && phase.block.hasSignedTx
        : phase.p === "failed" && phase.word === "Not sent");
      current = false;
      ctrl.dispose();
      assert.equal(env.sendCalls(), 0);
      assert.equal(env.decideCalls(), 0);
      assert.equal(store.lookup(env.multisig, env.index, "approve", signer, now()).status, "none");
    });
  });
}

for (const action of ["cancel", "reject", "approve", "approveAndExecute", "execute"] as const) {
  for (const retry of ["changed", "unavailable", "stable"] as const) {
    test(`${action} storage retry requires the same vote after a delay (${retry})`, async () => {
      const storage = new MemoryStorage();
      const save = storage.setItem.bind(storage);
      let full = false;
      storage.setItem = (k, value) => {
        if (full && k.startsWith("opensquadron.sign.pending.v1:")) throw new Error("QuotaExceededError");
        save(k, value);
      };
      await withWindowStorage(storage, async () => {
        const status = action === "cancel" || action === "execute" ? "approved" : "active";
        const env = makeEnv({ status, threshold: action === "cancel" || action === "approve" ? 2 : 1 });
        const signer = env.member.publicKey.toBase58();
        const other = env.other.publicKey.toBase58();
        const approved = action === "cancel" ? [signer, other] : action === "execute" ? [other] : [];
        env.setProposalState({ status, approved });
        const store = new PendingStore();
        const now = () => Number(NOW_S) * 1000;
        let calls = 0;
        const ctrl = createSignFlowController({
          engine: env.engine, multisig: env.multisig, index: env.index, action, signer,
          signTransaction: realSigner(env.member, () => { calls++; full = true; }),
          store, now, onPhase: () => undefined,
        });
        await ctrl.start();
        await ctrl.confirm();
        const blocked = ctrl.phase();
        assert.equal(blocked.p, "blocked");
        assert.ok(blocked.p === "blocked" && blocked.block.kind === "pendingPersist" && blocked.block.hasSignedTx);
        assert.equal(env.sendCalls(), 0);
        full = false;
        if (retry === "changed") {
          const field = status === "approved" ? "cancelled" : action === "reject" ? "rejected" : "approved";
          env.setProposalState({ status, approved, [field]: [other] });
        }
        if (retry === "unavailable") {
          env.engine.read = async () => { throw new Error("Offline"); };
          await ctrl.continueMemoryOnly();
        } else {
          await ctrl.retry();
        }
        assert.equal(calls, 1);
        assert.equal(env.sendCalls(), retry === "stable" ? 1 : 0);
        assert.equal(ctrl.phase().p, retry === "stable" ? "done" : "failed");
        assert.notEqual(store.lookup(env.multisig, env.index, action, signer, now()).status, "found");
        ctrl.dispose();
      });
    });
  }
}

test("a changed review after the wallet returns drops the signed packet", async () => {
  const env = makeEnv({ status: "active", threshold: 2 });
  const signer = env.member.publicKey.toBase58();
  const store = new PendingStore();
  const now = () => Number(NOW_S) * 1000;
  let signed = 0, checked = 0;
  const ctrl = createSignFlowController({
    engine: env.engine, multisig: env.multisig, index: env.index, action: "approve", signer,
    signTransaction: realSigner(env.member, () => { signed++; }),
    beforeWallet: () => { checked++; return signed === 0; },
    store, now, onPhase: () => undefined,
  });
  try {
    await ctrl.start();
    await ctrl.confirm();
    assert.equal(signed, 1);
    assert.equal(checked, 2);
    assert.equal(env.sendCalls(), 0);
    assert.equal(ctrl.phase().p, "failed");
    assert.notEqual(store.lookup(env.multisig, env.index, "approve", signer, now()).status, "found");
  } finally {
    ctrl.dispose();
  }
});

async function pendingVote() {
  const storage = new MemoryStorage();
  const env = makeEnv();
  const signer = env.member.publicKey.toBase58();
  const key = pendingStorageKey(env.multisig, signer);
  const calls = { decisions: 0, wallet: 0, send: 0, verified: 0 };
  const start = (network: "devnet" | "mainnet-beta", offline = false) => createSignFlowController({
    engine: env.engine, multisig: env.multisig, index: env.index, action: "approve", signer,
    signTransaction: realSigner(env.member, () => calls.wallet++),
    store: new PendingStore({ storage, locks: null }),
    recovery: { network, verify: async () => {
      calls.verified++;
      if (offline) throw new Error("Private provider context");
    } },
    now: () => Number(NOW_S) * 1000, onPhase: () => undefined,
  });
  env.setSend(async () => { calls.send++; throw new Error("Connection interrupted"); });
  env.setDecide(async () => ({ state: "undecided", message: "Waiting for confirmation." }));
  const writing = start("mainnet-beta");
  await writing.start();
  await writing.confirm();
  assert.equal(writing.phase().p, "unsettled");
  writing.dispose();
  assert.equal(calls.verified, 2, "network checked before sending and again before confirmation");
  calls.verified = 0;
  const raw = storage.getItem(key)!;
  assert.ok(raw);
  env.setDecide(async () => { calls.decisions++; return { state: "expired" }; });
  return { start, storage, key, calls, raw };
}

test("a Mainnet vote survives Devnet expiration and provider failure until Mainnet checks it", async () => {
  const { start, storage, key, calls, raw } = await pendingVote();
  const other = start("devnet");
  await other.start();
  const phase = other.phase();
  assert.equal(phase.p, "blocked");
  if (phase.p !== "blocked") throw new Error("Expected a recovery notice");
  assert.equal(phase.block.kind, "pendingNetwork");
  if (phase.block.kind !== "pendingNetwork") throw new Error("Wrong recovery notice");
  assert.match(phase.block.detail, /Mainnet/);
  assert.equal(phase.block.choice, undefined);
  await other.confirm();
  await other.retry();
  await other.continueMemoryOnly();
  assert.equal(calls.decisions, 0);
  assert.equal(calls.verified, 0);
  assert.equal(storage.getItem(key), raw);
  other.dispose();
  const [saved] = JSON.parse(raw);
  assert.equal(saved.network, "mainnet-beta");
  assert.deepEqual(Object.keys(saved).sort(), [
    "action", "createdAt", "index", "lastValidBlockHeight", "multisig", "network", "signature", "signer", "v",
  ]);
  const offline = start("mainnet-beta", true);
  await offline.start();
  assert.equal(offline.phase().p, "blocked");
  assert.doesNotMatch(JSON.stringify(offline.phase()), /Private provider/);
  assert.equal(calls.decisions, 0);
  assert.equal(calls.verified, 1);
  assert.equal(storage.getItem(key), raw);
  offline.dispose();
  const online = start("mainnet-beta");
  await online.start();
  assert.equal(online.phase().p, "failed");
  assert.equal(storage.getItem(key), null);
  assert.deepEqual(calls, { decisions: 1, wallet: 1, send: 1, verified: 3 });
  online.dispose();
});

test("a receipt from before network labels needs the original network confirmed before expiration", async () => {
  const { start, storage, key, calls, raw } = await pendingVote();
  const [old] = JSON.parse(raw);
  delete old.network;
  storage.setItem(key, JSON.stringify([old]));
  const reader = start("mainnet-beta");
  await reader.start();
  const phase = reader.phase();
  assert.equal(phase.p, "blocked");
  if (phase.p !== "blocked" || phase.block.kind !== "pendingNetwork") throw new Error("Expected an original network choice");
  assert.equal(phase.block.choice?.signature, old.signature);
  assert.match(phase.block.choice!.label, /Mainnet/);
  await reader.confirm();
  assert.equal(calls.decisions, 0);
  assert.equal(calls.verified, 0);
  await reader.retry();
  assert.equal(storage.getItem(key), null);
  assert.deepEqual(calls, { decisions: 1, wallet: 1, send: 1, verified: 2 });
  reader.dispose();
});

test("invalid receipt network stays locked and is not treated as a legacy record", async () => {
  const { start, storage, key, calls, raw } = await pendingVote();
  const [saved] = JSON.parse(raw);
  for (const network of [null, false, "testnet", "mainnet", {}]) {
    const damaged = JSON.stringify([{ ...saved, network }]);
    storage.setItem(key, damaged);
    const reader = start("mainnet-beta");
    await reader.start();
    const phase = reader.phase();
    assert.equal(phase.p, "blocked");
    if (phase.p === "blocked") assert.equal(phase.block.kind, "pendingCorrupt");
    assert.equal(storage.getItem(key), damaged);
    reader.dispose();
  }
  assert.deepEqual(calls, { decisions: 0, wallet: 1, send: 1, verified: 0 });
});

test("the same proposal under another signer, action or network cannot release an unsent execution", async () => {
  const env = makeEnv({ status: "active", threshold: 1 });
  const signer = env.member.publicKey.toBase58();
  const storage = new MemoryStorage();
  const save = storage.setItem.bind(storage);
  let full = false;
  let decisions = 0;
  let wallet = 0;
  storage.setItem = (key, value) => {
    if (full && key.startsWith("opensquadron.sign.pending.v1:")) throw new Error("QuotaExceededError");
    save(key, value);
  };
  const store = new PendingStore({ storage, locks: null });
  const open = (action: SheetAction, member: Keypair, network: "devnet" | "mainnet-beta") => createSignFlowController({
    engine: env.engine, multisig: env.multisig, index: env.index, action,
    signer: member.publicKey.toBase58(), store,
    signTransaction: realSigner(member, () => { wallet++; full = true; }),
    recovery: { network, verify: async () => { decisions++; } },
    now: () => Number(NOW_S) * 1000, onPhase: () => undefined,
  });
  const original = open("approveAndExecute", env.member, "mainnet-beta");
  await original.start();
  await original.confirm();
  const phase = original.phase();
  assert.ok(phase.p === "blocked" && phase.block.kind === "pendingPersist" && phase.block.hasSignedTx);
  assert.equal(decisions, 1, "the original release checked the signed action");
  decisions = 0;
  full = false;
  for (const other of [
    open("approveAndExecute", env.member, "devnet"),
    open("execute", env.other, "mainnet-beta"),
    open("approve", env.member, "mainnet-beta"),
  ]) {
    await other.start();
    await other.retry();
    await other.continueMemoryOnly();
    const notice = other.phase();
    assert.ok(notice.p === "blocked" && notice.block.kind === "pendingNetwork");
    assert.equal(env.sendCalls(), 0);
    assert.equal(decisions, 0);
    assert.ok(store.find(env.multisig, env.index, "approveAndExecute", signer)?.unsentSignedB64);
    other.dispose();
  }
  await original.retry();
  assert.equal(decisions, 3, "retry checks before send, before lookup and after terminal status");
  assert.equal(wallet, 1);
  assert.equal(env.sendCalls(), 1);
  original.dispose();
});

test("a combined execution with conflicting saved networks stays locked", async () => {
  const { storage, raw } = await pendingVote();
  const [record] = JSON.parse(raw);
  const { multisig, index, signer } = record;
  const combined = { ...record, action: "approveAndExecute" };
  storage.setItem(pendingStorageKey(multisig, signer), JSON.stringify([combined]));
  storage.setItem(pendingExecuteStorageKey(multisig, index), JSON.stringify([{ ...combined, network: "devnet" }]));
  const store = new PendingStore({ storage, locks: null });
  assert.equal(store.lookup(multisig, index, combined.action, signer).status, "corrupt");
});

function receiptFlow(action: "approve" | "execute" | "approveAndExecute" = "approve") {
  const env = makeEnv({ status: action === "execute" ? "approved" : "active", threshold: 1 });
  const storage = new MemoryStorage();
  const signer = env.member.publicKey.toBase58();
  const key = action === "approve" ? pendingStorageKey(env.multisig, signer) : pendingExecuteStorageKey(env.multisig, env.index);
  const controls = { switched: false, offline: false, wallet: 0, probes: 0, settled: 0, status: 0, resends: 0 };
  const settings = { ...defaultSettings({ serverUrl: "" }), rpcPrimary: A, rpcSecondary: B };
  const verify = async () => {
    controls.probes++;
    await verifySigningNetwork(settings, async (url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      assert.equal(method, "getGenesisHash");
      const secondary = String(url).startsWith(B);
      if (controls.offline && secondary) throw new Error("Provider request with private diagnostics");
      const result = GENESIS_HASH[controls.switched && secondary ? "devnet" : "mainnet-beta"];
      return Response.json({ jsonrpc: "2.0", id, result });
    });
  };
  const decide = env.engine.decideSignature!;
  env.engine.decideSignature = (sig, height, options) => {
    controls.status++;
    if (options?.signedB64 !== undefined) controls.resends++;
    return decide(sig, height, options);
  };
  const open = (other = false) => createSignFlowController({
    engine: env.engine, multisig: env.multisig, index: env.index, action, signer: other ? env.other.publicKey.toBase58() : signer,
    store: new PendingStore({ storage, locks: null }), signTransaction: realSigner(env.member, () => controls.wallet++),
    recovery: { network: "mainnet-beta", verify }, now: () => Number(NOW_S) * 1000, onPhase: () => undefined,
    onSettled: () => controls.settled++,
  });
  const send = async () => {
    const controller = open();
    await controller.start();
    assert.equal(controller.phase().p, "ready");
    await controller.confirm();
    return controller;
  };
  const pending = async () => {
    env.setDecide(async () => ({ state: "undecided", message: "Waiting." }));
    const first = await send();
    assert.equal(first.phase().p, "unsettled");
    first.dispose();
    return storage.getItem(key)!;
  };
  return { env, storage, controls, key, open, send, pending };
}

test("the original network is required before releasing a fresh signature and again before looking it up", async () => {
  const before = receiptFlow();
  before.controls.switched = true;
  const prevented = await before.send();
  assert.equal(prevented.phase().p, "failed");
  assert.equal(before.env.sendCalls(), 0);
  assert.equal(before.env.decideCalls(), 0);
  assert.equal(before.storage.getItem(before.key), null);
  prevented.dispose();

  const during = receiptFlow("execute");
  during.env.setSend(async () => { during.controls.switched = true; throw new Error("Ambiguous send"); });
  const sent = await during.send();
  assert.equal(sent.phase().p, "unsettled");
  assert.equal(during.env.decideCalls(), 0);
  const raw = during.storage.getItem(during.key);
  assert.ok(raw);
  await sent.retry();
  assert.equal(sent.phase().p, "blocked");
  assert.equal(during.storage.getItem(during.key), raw);
  assert.equal(during.env.decideCalls(), 0);
  during.controls.switched = false;
  await sent.retry();
  assert.equal(sent.phase().p, "done");
  assert.equal(during.env.sendCalls(), 1);
  assert.equal(during.controls.wallet, 1);
  assert.equal(during.controls.resends, 0);
  assert.equal(during.storage.getItem(during.key), null);
  sent.dispose();
});

for (const kind of ["confirmed", "failed", "expired"] as const)
  for (const resume of [false, true]) test((resume ? "recovered " : "fresh ") + kind + " receipt cannot settle across a provider change", async () => {
    const { env, storage, controls, key, open, send, pending } = receiptFlow(resume ? "execute" : "approve");
    const saved = resume ? await pending() : undefined;
    env.setDecide(async (signature) => {
      controls.switched = kind !== "failed";
      controls.offline = kind === "failed";
      if (kind === "expired") return { state: "expired" };
      return { state: kind, status: { signature, slot: SLOT, confirmationStatus: "confirmed", err: kind === "failed" ? "Failed" : null } };
    });
    const controller = resume ? open(true) : await send();
    if (resume) await controller.start();
    const phase = controller.phase();
    assert.ok(phase.p === "unsettled" && /both providers/.test(phase.message));
    assert.doesNotMatch(JSON.stringify(phase), /private diagnostics/);
    assert.equal(controls.settled, 0);
    assert.ok(storage.getItem(key));
    if (saved) assert.equal(storage.getItem(key), saved);
    controls.switched = controls.offline = false;
    env.setDecide(async () => ({ state: "expired" }));
    await controller.retry();
    assert.equal(controller.phase().p, "failed");
    assert.equal(storage.getItem(key), null);
    assert.equal(env.sendCalls(), 1);
    assert.equal(controls.wallet, 1);
    assert.equal(controls.resends, 1, "only the original send can carry signed bytes");
    controller.dispose();
  });

for (const fault of ["signature", "status", "error", "height", "network", "storage", "closed"] as const)
  test("status lookup preserves a pending vote on a changed " + fault, async () => {
    const { env, storage, controls, key, open, pending } = receiptFlow();
    const raw = await pending();
    const controller = open();
    let current = raw;
    const read = storage.getItem.bind(storage);
    env.setDecide(async (signature) => {
      if (fault === "closed") controller.dispose();
      if (fault === "height" || fault === "network") {
        const [receipt] = JSON.parse(raw);
        if (fault === "height") receipt.lastValidBlockHeight++;
        else receipt.network = "devnet";
        current = JSON.stringify([receipt]);
        storage.setItem(key, current);
      }
      if (fault === "storage") storage.getItem = () => { throw new Error("Read denied"); };
      return { state: "confirmed", status: {
        signature: fault === "signature" ? "wrong" : signature, slot: SLOT,
        confirmationStatus: fault === "status" ? "processed" : "finalized", err: fault === "error" ? "Failed" : null,
      } };
    });
    await controller.start();
    assert.equal(read(key), current);
    assert.equal(controls.settled, 0);
    assert.equal(controls.wallet, 1);
    assert.equal(env.sendCalls(), 1);
    assert.equal(controls.resends, 1);
    if (fault !== "closed") assert.equal(controller.phase().p, "unsettled");
    controller.dispose();
  });
