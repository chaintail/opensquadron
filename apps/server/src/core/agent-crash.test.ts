/**
 * Gap #8: Real child-process crash recovery for the agent host.
 *
 * Boots the real server (`startServer` + `loadConfig` from `core/index.ts`) in a separate Node
 * child process against on-disk SQLite (WAL), encrypted `AgentKeyService` (`AGENT_KEY_SECRET` +
 * `AGENT_KEYS_DIR`), `AGENT_SQUADRONS`, and two independent loopback LiteSVM RPC servers.
 * Completes a 2-of-2 policy quorum via HTTP, triggers `runNow`, sends `SIGKILL` to the child
 * process right inside the RPC server's `sendTransaction` handler AFTER the proposal tx lands
 * on LiteSVM (before SQLite commit/close), relaunches a fresh server child process on the exact
 * same SQLite + keys dir, and asserts WAL recovery, encrypted key reload, quorum policy retention,
 * zero duplicate proposals on re-run, and refusal if the agent key is elevated on-chain.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { Address, Sig } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { policySigningMessage, preparePolicy } from "@opensquadron/policy";
import { advance, makeSvm, requireSuccess, sendV0, setupMultisig } from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";
import { encodeBase58 } from "./base58.ts";
import { startLoopbackLiteSvmRpc } from "./testsupport/litesvm-rpc.ts";

const childEntryPath = new URL("./testsupport/agent-crash-child.ts", import.meta.url).pathname;

interface TestWallet {
  keypair: Keypair;
  address: Address;
  signMessage(message: string): Sig;
}

function makeWallet(): TestWallet {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  return {
    keypair,
    address: keypair.publicKey.toBase58(),
    signMessage(message: string): Sig {
      return encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
  };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  probe.close();
  await once(probe, "close");
  return address.port;
}

async function readResponse<T>(res: Response): Promise<{ status: number; text: string; json: T }> {
  const text = await res.text();
  return { status: res.status, text, json: (text ? JSON.parse(text) : null) as T };
}

async function signIn(baseUrl: string, origin: string, wallet: TestWallet): Promise<string> {
  const now = Date.now();
  const expiration = now + 600_000;
  const host = new URL(origin).host;
  const message = [
    `${host} wants you to sign in with your Solana account:`,
    wallet.address,
    "",
    "Sign in to OpenSquadron for this tab.",
    "",
    `URI: ${origin}/`,
    "Version: 1",
    "Chain ID: mainnet",
    `Nonce: ${randomBytes(16).toString("hex")}`,
    `Issued At: ${new Date(now).toISOString()}`,
    `Expiration Time: ${new Date(expiration).toISOString()}`,
  ].join("\n");
  const reply = await readResponse<{ token: string }>(await fetch(`${baseUrl}/v1/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: wallet.address, message, signature: wallet.signMessage(message) }),
  }));
  assert.equal(reply.status, 200, reply.text);
  return reply.json.token;
}

async function signPolicy(multisigAddr: Address, signer: TestWallet, overrides: Partial<PolicyBody> = {}): Promise<Policy> {
  const body: PolicyBody = {
    version: 1,
    monthlySpendUsd: "0",
    minRunwayMonths: 0,
    maxSingleAssetPct: 40,
    maxExecutionDiscountBps: 300,
    maxProviderSpreadBps: 100,
    maxPoolImpactBps: 100,
    hedgeBandPct: [{ symbol: "SOL", min: 0, max: 100 }],
    maxLeverage: "3",
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap"] },
    ...overrides,
  };
  const { hash, message } = await preparePolicy(multisigAddr, body);
  return { ...body, hash, signedBy: signer.address, sig: signer.signMessage(message) };
}

function executeConfigAction(
  svm: Svm,
  squad: TestMultisig,
  voters: readonly Keypair[],
  action: multisig.types.ConfigAction,
): bigint {
  const msAccount = multisig.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data)[0];
  const txIndex = BigInt(msAccount.transactionIndex.toString()) + 1n;
  const creator = voters[0]!;
  const createIx = multisig.instructions.configTransactionCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    creator: creator.publicKey,
    actions: [action],
  });
  const proposeIx = multisig.instructions.proposalCreate({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    creator: creator.publicKey,
  });
  requireSuccess(sendV0(svm, creator, [creator], [createIx, proposeIx]));
  for (const voter of voters) {
    const approveIx = multisig.instructions.proposalApprove({
      multisigPda: squad.multisigPda,
      transactionIndex: txIndex,
      member: voter.publicKey,
    });
    requireSuccess(sendV0(svm, voter, [voter], [approveIx]));
  }
  const timeLock = BigInt(msAccount.timeLock);
  if (timeLock > 0n) advance(svm, { slots: 2n, secs: timeLock + 2n });
  const execIx = multisig.instructions.configTransactionExecute({
    multisigPda: squad.multisigPda,
    transactionIndex: txIndex,
    member: creator.publicKey,
    rentPayer: creator.publicKey,
  });
  requireSuccess(sendV0(svm, creator, [creator], [execIx]));
  advance(svm, { slots: 1n, secs: 1n });
  return txIndex;
}

interface ChildServerHandle {
  child: ChildProcess;
  exited: Promise<[number | null, NodeJS.Signals | null]>;
  stdout(): string;
  stderr(): string;
}

async function spawnServerChild(scriptPath: string, env: NodeJS.ProcessEnv): Promise<ChildServerHandle> {
  const child = spawn(process.execPath, [scriptPath], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  child.stderr!.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (out.includes("OpenSquadron server listening.")) resolve();
    };
    child.stdout!.on("data", check);
    void exited.then(([code, signal]) => {
      reject(new Error(`Server child exited (${String(code)}/${String(signal)}) before listening.\nstdout: ${out}\nstderr: ${err}`));
    });
  });
  return {
    child,
    exited,
    stdout: () => out,
    stderr: () => err,
  };
}

test("Gap #8: SIGKILL mid-sendTransaction recovers SQLite WAL, encrypted key, quorum policy and creates zero duplicate proposals on restart", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "gap08-agent-crash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dbPath = join(root, "opensquadron.sqlite");
  const keysDir = join(root, "keys");
  const keyMaterial = randomBytes(32).toString("base64");

  const human1 = makeWallet();
  const human2 = makeWallet();
  const svm = makeSvm();
  svm.airdrop(human1.keypair.publicKey, 2_000_000_000n);
  svm.airdrop(human2.keypair.publicKey, 2_000_000_000n);

  const squad = setupMultisig(svm, {
    member: human1.keypair,
    threshold: 2,
    timeLock: 60,
    members: [
      { key: human1.keypair.publicKey, permissions: multisig.types.Permissions.all() },
      { key: human2.keypair.publicKey, permissions: multisig.types.Permissions.all() },
    ],
  });
  const multisigAddr = squad.multisigPda.toBase58();
  // Fund vault 0 with 500 SOL (100% SOL -> triggers singleAsset > 40% breach).
  svm.airdrop(squad.vaultPda, 500_000_000_000n);

  const rpc = await startLoopbackLiteSvmRpc(svm);
  t.after(() => rpc.close());

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const serverEnv: NodeJS.ProcessEnv = {
    HOST: "127.0.0.1",
    PORT: String(port),
    SIWS_ORIGIN: `${origin}/`,
    DATABASE_PATH: dbPath,
    RPC_URL: rpc.primaryUrl,
    READ_RPC_SECONDARY: rpc.secondaryUrl,
    AGENT_SQUADRONS: multisigAddr,
    AGENT_KEY_SECRET: keyMaterial,
    AGENT_KEYS_DIR: keysDir,
  };

  let activeChild: ChildServerHandle | undefined;
  t.after(async () => {
    if (activeChild && activeChild.child.exitCode === null && activeChild.child.signalCode === null) {
      activeChild.child.kill("SIGKILL");
      await activeChild.exited;
    }
  });

  // 1. Boot server process #1.
  const child1 = await spawnServerChild(childEntryPath, serverEnv);
  activeChild = child1;

  // 2. Sign in both human voters via real SIWS HTTP endpoint.
  const token1 = await signIn(origin, origin, human1);
  const token2 = await signIn(origin, origin, human2);

  // 3. Create sealed agent key via HTTP POST /v1/squadrons/:ms/agent.
  const createReply = await readResponse<{ agent: { key: Address; state: string } }>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
      body: JSON.stringify({ label: "Crash recovery agent", duties: ["watch"] }),
    }),
  );
  assert.equal(createReply.status, 201, createReply.text);
  const created = createReply.json;
  const agentKey = created.agent.key;
  assert.equal(created.agent.state, "notMember");

  // 4. Add the agent key as Initiate-only on LiteSVM via real 2-of-2 Squads v4 config tx and fund its rent.
  const txBeforeProposal = executeConfigAction(svm, squad, [human1.keypair, human2.keypair], {
    __kind: "AddMember",
    newMember: {
      key: new PublicKey(agentKey),
      permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]),
    },
  });
  svm.airdrop(new PublicKey(agentKey), 1_000_000_000n);

  // 5. Complete 2-of-2 policy quorum via HTTP (PUT /policy -> waitingForSignatures, POST /policy/signatures -> approved).
  const pol = await signPolicy(multisigAddr, human1);
  const putPol = await readResponse<unknown>(await fetch(`${origin}/v1/squadrons/${multisigAddr}/policy`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
    body: JSON.stringify(pol),
  }));
  assert.equal(putPol.status, 200, putPol.text);

  const waitingViewReply = await readResponse<{ state: string; policyApproval?: { state: string; remainingSignatures?: number } }>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`),
  );
  assert.equal(waitingViewReply.status, 200, waitingViewReply.text);
  assert.equal(waitingViewReply.json.state, "active");
  assert.equal(waitingViewReply.json.policyApproval?.state, "waitingForSignatures");
  assert.equal(waitingViewReply.json.policyApproval?.remainingSignatures, 1);

  const cosigReply = await readResponse<{ state: string; validSignatures: number; remainingSignatures: number }>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/policy/signatures`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token2}` },
      body: JSON.stringify({
        hash: pol.hash,
        signedBy: human2.address,
        sig: human2.signMessage(policySigningMessage(multisigAddr, pol)),
      }),
    }),
  );
  assert.equal(cosigReply.status, 201, cosigReply.text);
  assert.equal(cosigReply.json.state, "approved");
  assert.equal(cosigReply.json.validSignatures, 2);
  assert.equal(cosigReply.json.remainingSignatures, 0);

  // 6. Arm SIGKILL inside the loopback RPC server's sendTransaction handler right AFTER the tx lands on LiteSVM.
  const killed = Promise.withResolvers<string>();
  rpc.setOnSendTransactionLanded((record) => {
    child1.child.kill("SIGKILL");
    killed.resolve(record.signature);
    return "abort";
  });

  // 7. Trigger runNow via HTTP; expect the connection to break when SIGKILL hits mid-sendTransaction.
  const runPromise = fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
    body: JSON.stringify({ runNow: true }),
  }).then(async (res) => ({ ok: true as const, status: res.status, text: await res.text() }), (err: unknown) => ({ ok: false as const, err }));

  const firstEvent = await Promise.race([
    killed.promise.then((sig) => ({ kind: "killed" as const, sig })),
    runPromise.then((reply) => ({ kind: "runReturned" as const, reply })),
  ]);
  if (firstEvent.kind === "runReturned") {
    const runsDebug = firstEvent.reply.ok
      ? await (await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent/runs`, { headers: { authorization: `Bearer ${token1}` } })).text()
      : String(firstEvent.reply.err);
    assert.fail(`runNow returned without broadcasting sendTransaction: ${JSON.stringify(firstEvent.reply)} | runs=${runsDebug} | childStderr=${child1.stderr()}`);
  }
  const landedSignature = firstEvent.sig;
  assert.ok(landedSignature.length > 30);
  const [exitCode1, exitSignal1] = await child1.exited;
  assert.equal(exitCode1, null);
  assert.equal(exitSignal1, "SIGKILL");
  await runPromise;
  activeChild = undefined;

  // Confirm the proposal transaction genuinely landed on LiteSVM before the crash.
  assert.equal(rpc.sent.length, 1);
  const msAfterCrash = multisig.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data)[0];
  const proposalIndex = BigInt(msAfterCrash.transactionIndex.toString());
  assert.equal(proposalIndex, txBeforeProposal + 1n);

  // Disarm SIGKILL hook before relaunching the server.
  rpc.setOnSendTransactionLanded(undefined);

  // 8. Relaunch a fresh server process on the EXACT same SQLite DB + keys dir + secret.
  const child2 = await spawnServerChild(childEntryPath, serverEnv);
  activeChild = child2;

  // Verify health, WAL recovery, quorum policy retention, and encrypted key reload.
  const healthRes = await fetch(`${origin}/v1/health`);
  assert.equal(healthRes.status, 200);

  const policyReply = await readResponse<Policy>(await fetch(`${origin}/v1/squadrons/${multisigAddr}/policy`));
  assert.equal(policyReply.status, 200, policyReply.text);
  assert.equal(policyReply.json.version, 1);
  assert.equal(policyReply.json.hash, pol.hash);

  const agentReply = await readResponse<{ key: Address; state: string; policyApproval?: { state: string } }>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`),
  );
  assert.equal(agentReply.status, 200, agentReply.text);
  assert.equal(agentReply.json.key, agentKey);
  assert.equal(agentReply.json.state, "active");
  assert.equal(agentReply.json.policyApproval?.state, "approved");

  // Re-run via HTTP using the pre-crash SIWS session token (retained across WAL recovery!).
  // Boot #2's initial scheduler tick may still be running its post-crash dedupe check, so wait
  // briefly if it reports 409 AGENT_BUSY.
  let rerunReply = await readResponse<{ error?: { code?: string } }>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
      body: JSON.stringify({ runNow: true }),
    }),
  );
  for (let attempt = 0; attempt < 40 && rerunReply.status === 409 && rerunReply.json?.error?.code === "AGENT_BUSY"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    rerunReply = await readResponse<{ error?: { code?: string } }>(
      await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
        body: JSON.stringify({ runNow: true }),
      }),
    );
  }
  assert.equal(rerunReply.status, 200, rerunReply.text);

  const runsReply = await readResponse<{ runId: string; status: string; breachKey?: string; proposal?: { index: string }; error?: string }[]>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent/runs`, {
      headers: { authorization: `Bearer ${token1}` },
    }),
  );
  assert.equal(runsReply.status, 200, runsReply.text);

  // ZERO duplicate proposals on LiteSVM!
  assert.equal(
    rpc.sent.length,
    1,
    `Re-running after SIGKILL recovery must never broadcast a duplicate proposal; sent=${JSON.stringify(rpc.sent.map((s) => ({ sig: s.signature, slot: s.slot })))} runs=${runsReply.text}`,
  );
  const msAfterRerun = multisig.accounts.Multisig.deserialize(svm.getAccount(squad.multisigPda)!.data)[0];
  assert.equal(BigInt(msAfterRerun.transactionIndex.toString()), proposalIndex);
  assert.ok(runsReply.json.length >= 1);
  assert.equal(runsReply.json[0]!.status, "advised");

  // 9. Elevate the agent key to Vote on-chain -> server refuses runNow with 409 AGENT_OVERPRIVILEGED.
  executeConfigAction(svm, squad, [human1.keypair, human2.keypair], {
    __kind: "RemoveMember",
    oldMember: new PublicKey(agentKey),
  });
  executeConfigAction(svm, squad, [human1.keypair, human2.keypair], {
    __kind: "AddMember",
    newMember: {
      key: new PublicKey(agentKey),
      permissions: multisig.types.Permissions.all(),
    },
  });
  const elevatedViewReply = await readResponse<{ state: string }>(await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`));
  assert.equal(elevatedViewReply.status, 200, elevatedViewReply.text);
  assert.equal(elevatedViewReply.json.state, "notMember");

  const refusedRunReply = await readResponse<{ error: { code: string } }>(
    await fetch(`${origin}/v1/squadrons/${multisigAddr}/agent`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${token1}` },
      body: JSON.stringify({ runNow: true }),
    }),
  );
  assert.equal(refusedRunReply.status, 409, refusedRunReply.text);
  assert.equal(refusedRunReply.json.error.code, "AGENT_OVERPRIVILEGED");
  assert.equal(rpc.sent.length, 1);

  // 10. Clean SIGTERM shutdown & verify SQLite integrity check passes after WAL recovery.
  child2.child.kill("SIGTERM");
  const [exitCode2, exitSignal2] = await child2.exited;
  activeChild = undefined;
  assert.equal(exitSignal2, null);
  assert.equal(exitCode2, 0, child2.stderr());

  const db = new DatabaseSync(dbPath);
  try {
    const integrity = (db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[])
      .map((row) => row.integrity_check);
    assert.deepEqual(integrity, ["ok"]);
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    assert.deepEqual(fk, []);
  } finally {
    db.close();
  }
});
