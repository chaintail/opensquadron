/**
 * End-to-end unit regression tests for the S11 signing flow controller (AND-01, AND-02, AND-06)
 * using real Squads account bytes, verifyPrepared, and real Ed25519 keypairs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, SignatureStatus, U64 } from "@opensquadron/contracts";
import { RpcError, TransactionExpiredError } from "@opensquadron/solana";
import { multisigPda, proposalPda, transactionPda, vaultPda } from "@opensquadron/squads";
import { createSignEngine } from "./engine.ts";
import type { SheetAction, SignEngine, SignatureDecision, SigningRead, SigningRpc } from "./engine.ts";
import { writeClock, writeMultisig, writeProposal, writeVaultTransaction } from "./fixture/accounts.ts";
import { createSignFlowController, PendingStore, TRANSACTION_EXPIRED } from "./flow.ts";
import type { Phase, SignTransaction } from "./flow.ts";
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
  sendCalls: () => number;
  decideCalls: () => number;
}

function makeEnv(opts: { unknown?: boolean; status?: "active" | "approved"; timeLockSec?: number } = {}): FixtureEnv {
  const member = Keypair.generate();
  const other = Keypair.generate();
  const createKey = Keypair.generate().publicKey.toBase58();
  const multisig = multisigPda(createKey);
  const index: U64 = "1";
  const store = new Map<Address, { owner: Address; data: Uint8Array }>();

  store.set(multisig, {
    owner: SQUADS,
    data: writeMultisig({
      createKey,
      configAuthority: null,
      threshold: 1,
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

  const setVaultTx = (unknown: boolean) => {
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
            { pubkey: other.publicKey, isSigner: false, isWritable: true },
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
    store.set(transactionPda(multisig, index), {
      owner: SQUADS,
      data: writeVaultTransaction({
        multisig,
        creator: member.publicKey.toBase58(),
        index: 1n,
        bump: 255,
        vaultIndex: 0,
        vaultBump: 255,
        ephemeralSignerBumps: [],
        message,
      }),
    });
  };

  setVaultTx(opts.unknown ?? false);
  store.set(proposalPda(multisig, index), {
    owner: SQUADS,
    data: writeProposal({
      multisig,
      transactionIndex: 1n,
      status: opts.status ?? "active",
      timestamp: NOW_S - 60n,
      bump: 255,
      approved: opts.status === "approved" ? [other.publicKey.toBase58()] : [],
      rejected: [],
      cancelled: [],
    }),
  });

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
    read: (m, i) => base.read(m, i),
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
