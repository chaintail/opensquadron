/**
 * AGT-04 acceptance: a forged vote and a config create are refused before signing; the key file is
 * unreadable without the server secret; a paused agent signs nothing. Every key here is generated in
 * the test; the chain is the testkit SVM with the Squads program.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import {
  AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { PreparedTx, SignIntent } from "@opensquadron/contracts";
import {
  SQUADS_PROGRAM_ID, checkProposalOnly, isTxRefusedError, sha256Hex, squadsInstructionName,
} from "@opensquadron/txcheck";
import { encodeBase58 } from "../../core/base58.ts";
import { AgentKeyError, AgentKeyService, ServerSecret, isAgentKeyError } from "./index.ts";
import { rigKeyAddress, runImport } from "./import-key.ts";
import { agentChain, futureSquadron } from "./test-chain.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempRoot(): string {
  const r = mkdtempSync(join(tmpdir(), "agt04-"));
  roots.push(r);
  return r;
}

function newSecret(): { secret: ServerSecret; text: string } {
  const text = randomBytes(32).toString("base64");
  return { secret: ServerSecret.fromText(text), text };
}

function service(secret = newSecret().secret, dir = join(tempRoot(), "keys")): AgentKeyService {
  return new AgentKeyService({ dir, secret });
}

/** A Solana CLI keypair file's bytes and every printable form of its secret. */
function solanaKeypair(): { address: string; file: Buffer; forms: string[] } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const full = Buffer.concat([seed, pub]);
  const json = JSON.stringify([...full]);
  return {
    address: encodeBase58(pub),
    file: Buffer.from(json),
    forms: [seed.toString("hex"), seed.toString("base64"), seed.toString("base64url"), encodeBase58(seed), encodeBase58(full), JSON.stringify([...seed]).slice(1, -1), json],
  };
}

function assertNoForms(text: string, forms: string[]): void {
  for (const f of forms) assert.ok(!text.includes(f), "secret material appeared in output");
}

async function caught(p: Promise<unknown> | (() => unknown)): Promise<unknown> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e;
  }
  assert.fail("expected an error");
}

async function codeOf(p: Promise<unknown> | (() => unknown)): Promise<string> {
  const e = await caught(p);
  if (isAgentKeyError(e)) return e.code;
  if (isTxRefusedError(e)) return e.refusal.code;
  throw e;
}

test("a created key signs a real proposal that lands on chain, and an Initiate-only AddMember is returned", async () => {
  const svc = service();
  const { createKey, multisig } = futureSquadron();
  const issued = svc.create(multisig);
  assert.deepEqual(issued.addMember, { op: "addMember", newMember: { key: issued.key.address, initiate: true, vote: false, execute: false } });
  assert.equal(issued.key.paused, false);
  assert.equal(issued.key.origin, "generated");
  const chain = agentChain(createKey, issued.key.address);
  const signed = await svc.signProposal(multisig, await chain.proposal(), chain.shown(1n));
  assert.equal(chain.send(signed.txB64), null);
  assert.equal(chain.proposalStatus(1n), "Active");
});

test("a forged vote and a config create are refused before the key is decrypted", async () => {
  const dir = join(tempRoot(), "keys");
  const { createKey, multisig } = futureSquadron();
  const issued = service(newSecret().secret, dir).create(multisig);
  const chain = agentChain(createKey, issued.key.address);
  const right = service(newSecret().secret, dir); // wrong secret: decrypting would read keyUnreadable
  // the key file was sealed under another secret, so any refusal here came before decryption
  for (const purpose of ["proposal.vote", "proposal.create"] as const) {
    assert.equal(await codeOf(right.signProposal(multisig, chain.forgedVote(1n, purpose), chain.shown())), "agentVoteForbidden");
  }
  assert.equal(await codeOf(right.signProposal(multisig, chain.configCreate(1n), chain.shown())), "agentConfigForbidden");
  assert.equal(await codeOf(right.signProposal(multisig, await chain.proposal(), chain.shown())), "keyUnreadable");
  assert.equal(chain.proposalStatus(1n), null);
});

test("the key file is unreadable without the server secret", async () => {
  const dir = join(tempRoot(), "keys");
  const { createKey, multisig } = futureSquadron();
  const owner = newSecret();
  const svc = service(owner.secret, dir);
  const issued = svc.create(multisig);
  const file = join(dir, `${multisig}.json`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(stored.address, issued.key.address);
  assert.equal(Buffer.from(stored.sealed.ct, "base64").length, 32);
  const chain = agentChain(createKey, issued.key.address);
  // another secret, and the same secret bytes in another encoding
  assert.equal(await codeOf(service(newSecret().secret, dir).signProposal(multisig, await chain.proposal(), chain.shown())), "keyUnreadable");
  const hex = ServerSecret.fromText(Buffer.from(owner.text, "base64").toString("hex"));
  const signed = await service(hex, dir).signProposal(multisig, await chain.proposal(), chain.shown());
  assert.equal(chain.send(signed.txB64), null);
  // a sealed key opens only for its own squadron and address
  const other = futureSquadron().multisig;
  assert.equal(await codeOf(() => owner.secret.open(other, stored.address, stored.sealed)), "keyUnreadable");
  assert.equal(await codeOf(() => owner.secret.open(multisig, solanaKeypair().address, stored.sealed)), "keyUnreadable");
  owner.secret.open(multisig, stored.address, stored.sealed).fill(0);
  // a flipped ciphertext bit does not open
  const ct = Buffer.from(stored.sealed.ct, "base64");
  ct[0] = ct[0]! ^ 1;
  writeFileSync(file, JSON.stringify({ ...stored, sealed: { ...stored.sealed, ct: ct.toString("base64") } }), { mode: 0o600 });
  assert.equal(await codeOf(svc.signProposal(multisig, await chain.proposal(), chain.shown(2n))), "keyUnreadable");
});

test("a paused agent signs nothing, from any service instance, until resumed", async () => {
  const dir = join(tempRoot(), "keys");
  const { secret } = newSecret();
  const a = service(secret, dir);
  const b = service(secret, dir);
  const { createKey, multisig } = futureSquadron();
  const issued = a.create(multisig);
  const chain = agentChain(createKey, issued.key.address);
  assert.equal(b.pause(multisig).paused, true);
  assert.equal(a.get(multisig)?.paused, true);
  assert.equal(await codeOf(a.signProposal(multisig, await chain.proposal(), chain.shown())), "paused");
  // paused is checked before the guard and before decryption
  assert.equal(await codeOf(service(newSecret().secret, dir).signProposal(multisig, chain.forgedVote(1n), chain.shown())), "paused");
  assert.equal(chain.proposalStatus(1n), null);
  assert.equal(a.resume(multisig).paused, false);
  const signed = await a.signProposal(multisig, await chain.proposal(), chain.shown());
  assert.equal(chain.send(signed.txB64), null);
  assert.equal(chain.proposalStatus(1n), "Active");
});

test("a key signs only for its own squadron", async () => {
  const svc = service();
  const first = futureSquadron();
  const second = futureSquadron();
  const k1 = svc.create(first.multisig);
  svc.create(second.multisig);
  const chain = agentChain(first.createKey, k1.key.address);
  // squadron one's transaction is refused under squadron two's key, before signing
  assert.equal(await codeOf(svc.signProposal(second.multisig, await chain.proposal(), chain.shown())), "wrongMultisig");
  assert.equal(await codeOf(svc.signProposal(futureSquadron().multisig, await chain.proposal(), chain.shown())), "notFound");
});

test("import from a path or from bytes; the expected address is enforced; bytes are wiped", async () => {
  const svc = service();
  const kp = solanaKeypair();
  const path = join(tempRoot(), "agent.json");
  writeFileSync(path, kp.file, { mode: 0o600 });
  const { createKey, multisig } = futureSquadron();
  assert.equal(await codeOf(() => svc.importKey(multisig, { path }, { expectAddress: solanaKeypair().address })), "keyMismatch");
  const issued = svc.importKey(multisig, { path }, { expectAddress: kp.address });
  assert.equal(issued.key.address, kp.address);
  assert.equal(issued.key.origin, "imported");
  assert.equal(await codeOf(() => svc.importKey(multisig, { path })), "exists");
  assert.equal(await codeOf(() => svc.create(multisig)), "exists");
  const chain = agentChain(createKey, kp.address);
  assert.equal(chain.send((await svc.signProposal(multisig, await chain.proposal(), chain.shown())).txB64), null);

  const other = solanaKeypair();
  const bytes = Uint8Array.from(other.file);
  assert.equal(svc.importKey(futureSquadron().multisig, { bytes }).key.address, other.address);
  assert.ok(bytes.every((b) => b === 0));
  const raw = Uint8Array.from(JSON.parse(solanaKeypair().file.toString()) as number[]);
  assert.equal(svc.importKey(futureSquadron().multisig, { bytes: raw }).key.origin, "imported");
});

test("bad key files are refused with fixed messages that never echo the key", async () => {
  const svc = service();
  const kp = solanaKeypair();
  const numbers = JSON.parse(kp.file.toString()) as number[];
  const mismatched = [...numbers.slice(0, 32), ...(JSON.parse(solanaKeypair().file.toString()) as number[]).slice(32)];
  const cases: [Uint8Array, string][] = [
    [Buffer.from(JSON.stringify(numbers.slice(0, 63))), "keyInvalid"],
    [Buffer.from(JSON.stringify([...numbers, 1])), "keyInvalid"],
    [Buffer.from(JSON.stringify([256, ...numbers.slice(1)])), "keyInvalid"],
    [Buffer.from(`${JSON.stringify(numbers)} x`), "keyInvalid"],
    [Buffer.from(JSON.stringify(numbers).replace(",", ";")), "keyInvalid"],
    [Buffer.from(JSON.stringify(mismatched)), "keyMismatch"],
    [Uint8Array.from(numbers.slice(0, 32)), "keyInvalid"],
  ];
  for (const [bytes, code] of cases) {
    const e = await caught(() => svc.importKey(futureSquadron().multisig, { bytes: Uint8Array.from(bytes) }));
    assert.ok(e instanceof AgentKeyError);
    assert.equal(e.code, code);
    assertNoForms(`${e.message}\n${e.stack}\n${inspect(e)}\n${JSON.stringify(e)}`, kp.forms);
  }
  const missing = await caught(() => svc.importKey(futureSquadron().multisig, { path: join(tempRoot(), "absent.json") }));
  assert.ok(isAgentKeyError(missing) && missing.code === "keySourceUnreadable" && !missing.message.includes("absent"));
  assert.equal(await codeOf(() => svc.importKey("../../etc/passwd", { bytes: kp.file })), "squadronInvalid");
});

test("no key or secret reaches a record, a view, an error, a log line or an inspection", async () => {
  const dir = join(tempRoot(), "keys");
  const owner = newSecret();
  const svc = service(owner.secret, dir);
  const kp = solanaKeypair();
  const { createKey, multisig } = futureSquadron();
  const issued = svc.importKey(multisig, { bytes: Uint8Array.from(kp.file) });
  const chain = agentChain(createKey, kp.address);
  const secretForms = [owner.text, Buffer.from(owner.text, "base64").toString("hex")];
  const outputs = [
    readFileSync(join(dir, `${multisig}.json`), "utf8"),
    JSON.stringify(issued),
    JSON.stringify(svc.list()),
    JSON.stringify(svc),
    inspect(svc, { depth: 10, showHidden: true }),
    inspect(owner.secret, { depth: 10, showHidden: true }),
    JSON.stringify(owner.secret),
  ];
  for (const p of [svc.signProposal(multisig, chain.forgedVote(1n), chain.shown()), svc.signProposal(multisig, chain.configCreate(1n), chain.shown()), service(newSecret().secret, dir).signProposal(multisig, await chain.proposal(), chain.shown())]) {
    const e = await caught(p);
    outputs.push(String(e), inspect(e, { depth: 10, showHidden: true }), JSON.stringify(e));
  }
  for (const o of outputs) assertNoForms(o, [...kp.forms, ...secretForms]);
});

test("the server secret comes from the environment and must be 32 bytes or more", async () => {
  assert.equal(await codeOf(() => ServerSecret.fromEnv({})), "secretMissing");
  assert.equal(await codeOf(() => ServerSecret.fromEnv({ AGENT_KEY_SECRET: randomBytes(16).toString("base64") })), "secretInvalid");
  assert.equal(await codeOf(() => ServerSecret.fromEnv({ AGENT_KEY_SECRET: "not a secret!" })), "secretInvalid");
  ServerSecret.fromEnv({ AGENT_KEY_SECRET: randomBytes(32).toString("hex") });
  ServerSecret.fromEnv({ AGENT_KEY_SECRET: randomBytes(48).toString("base64url") });
  const dir = join(tempRoot(), "keys");
  const svc = AgentKeyService.fromEnv({ AGENT_KEY_SECRET: randomBytes(32).toString("base64"), AGENT_KEYS_DIR: dir });
  svc.create(futureSquadron().multisig);
  assert.equal(svc.list().length, 1);
});

test("the store refuses a shared directory and a readable key file", async () => {
  const root = tempRoot();
  const open = join(root, "open");
  service(undefined, open);
  chmodSync(open, 0o755);
  assert.equal(await codeOf(() => service(undefined, open)), "storeUnsafe");
  const dir = join(root, "keys");
  const svc = service(undefined, dir);
  const { multisig } = futureSquadron();
  svc.create(multisig);
  chmodSync(join(dir, `${multisig}.json`), 0o644);
  assert.equal(await codeOf(() => svc.get(multisig)), "storeUnsafe");
  chmodSync(join(dir, `${multisig}.json`), 0o600);
  renameSync(join(dir, `${multisig}.json`), join(dir, `${multisig}.json.moved`));
  assert.equal(svc.get(multisig), null);
});

test("the import command seals a rig key against its recorded address and prints no key", async () => {
  assert.equal(rigKeyAddress("demo-agent"), "GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa");
  const root = tempRoot();
  const kp = solanaKeypair();
  const path = join(root, "agent.json");
  writeFileSync(path, kp.file, { mode: 0o600 });
  const env = { AGENT_KEY_SECRET: randomBytes(32).toString("base64"), AGENT_KEYS_DIR: join(root, "keys") };
  const lines: string[] = [];
  const { multisig } = futureSquadron();
  // the generated key is not the recorded demo agent key
  assert.equal(runImport(["--multisig", multisig, "--key-file", path], env, (l) => lines.push(l)), 1);
  assert.match(lines.at(-1)!, /keyMismatch/);
  assert.equal(runImport(["--multisig", multisig, "--key-file", path, "--expect", kp.address], env, (l) => lines.push(l)), 0);
  const out = JSON.parse(lines.at(-1)!);
  assert.equal(out.address, kp.address);
  assert.deepEqual(out.addMember.newMember, { key: kp.address, initiate: true, vote: false, execute: false });
  assert.equal(runImport(["--multisig", multisig], env, (l) => lines.push(l)), 2);
  assert.equal(runImport(["--multisig", multisig, "--key-file", path, "--expect", kp.address], {}, (l) => lines.push(l)), 1);
  assert.match(lines.at(-1)!, /secretMissing/);
  for (const l of lines) assertNoForms(l, [...kp.forms, env.AGENT_KEY_SECRET]);
  assert.ok(PublicKey.isOnCurve(new PublicKey(out.address).toBytes()));
});

test("AG-5: signProposal forwards VerifyOptions (fee ceiling, lookup tables, buffer evidence) to the proposal-only guard", async () => {
  const BLOCKHASH = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA";
  const dir = join(tempRoot(), "keys");
  const svc = service(undefined, dir);
  const { multisig: multisigStr } = futureSquadron();
  const multisigPda = new PublicKey(multisigStr);
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  const { key } = svc.create(multisigStr);
  const agent = new PublicKey(key.address);
  const index = 3n;

  // 1. Fee ceiling option forwarded (exact f-options-dropped proof).
  const inner = new TransactionMessage({
    payerKey: vaultPda,
    recentBlockhash: BLOCKHASH,
    instructions: [SystemProgram.transfer({ fromPubkey: vaultPda, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000 })],
  });
  const ixs = [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
    multisig.instructions.vaultTransactionCreate({
      multisigPda, transactionIndex: index, creator: agent, rentPayer: agent,
      vaultIndex: 0, ephemeralSigners: 0, transactionMessage: inner, memo: "agent:run-1",
    }),
    multisig.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator: agent, rentPayer: agent }),
  ];
  const message = new TransactionMessage({ payerKey: agent, recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message();
  const prepared: PreparedTx = {
    txB64: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"),
    purpose: "proposal.create",
    multisig: multisigStr,
    transactionIndex: index.toString(),
    feePayer: key.address,
    requiredSigners: [key.address],
    squadsInstructions: ixs
      .filter((ix) => ix.programId.toBase58() === SQUADS_PROGRAM_ID)
      .map((ix) => squadsInstructionName(ix.data) ?? "unknown"),
    preludePrograms: [],
    computeUnitLimit: 0,
    lastValidBlockHeight: 1000,
  };
  const payload = Uint8Array.from(multisig.utils.transactionMessageToMultisigTransactionMessageBytes({
    message: inner, addressLookupTableAccounts: [], vaultPda,
  }));
  const intent: SignIntent = {
    action: "vault.create", multisig: multisigStr, vaultIndex: 0,
    transactionIndex: index.toString(), payloadHash: sha256Hex(payload),
  };
  const strict = { maxPriorityFeeLamports: 1n };

  assert.equal(checkProposalOnly(prepared, key.address, intent, strict).ok, false);
  assert.equal(await codeOf(svc.signProposal(multisigStr, prepared, intent, strict)), "priorityFeeTooHigh");
  const signedDefault = await svc.signProposal(multisigStr, prepared, intent);
  assert.ok(signedDefault.signature.length > 0);

  // 2. Lookup tables forwarded: refused without lookupTables, signed when verified lookupTables are supplied.
  const recipient = Keypair.generate().publicKey;
  const altKey = Keypair.generate().publicKey;
  const altAccount = new AddressLookupTableAccount({
    key: altKey,
    state: {
      deactivationSlot: BigInt("18446744073709551615"),
      lastExtendedSlot: 1,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
      addresses: [recipient],
    },
  });
  const altInner = new TransactionMessage({
    payerKey: vaultPda,
    recentBlockhash: BLOCKHASH,
    instructions: [SystemProgram.transfer({ fromPubkey: vaultPda, toPubkey: recipient, lamports: 500_000 })],
  });
  const altIxs = [
    multisig.instructions.vaultTransactionCreate({
      multisigPda, transactionIndex: index, creator: agent, rentPayer: agent,
      vaultIndex: 0, ephemeralSigners: 0, transactionMessage: altInner,
      addressLookupTableAccounts: [altAccount], memo: "agent:run-2",
    }),
    multisig.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator: agent, rentPayer: agent }),
  ];
  const altMsg = new TransactionMessage({ payerKey: agent, recentBlockhash: BLOCKHASH, instructions: altIxs }).compileToV0Message();
  const altPrepared: PreparedTx = {
    txB64: Buffer.from(new VersionedTransaction(altMsg).serialize()).toString("base64"),
    purpose: "proposal.create",
    multisig: multisigStr,
    transactionIndex: index.toString(),
    feePayer: key.address,
    requiredSigners: [key.address],
    squadsInstructions: altIxs
      .filter((ix) => ix.programId.toBase58() === SQUADS_PROGRAM_ID)
      .map((ix) => squadsInstructionName(ix.data) ?? "unknown"),
    preludePrograms: [],
    computeUnitLimit: 0,
    lastValidBlockHeight: 1000,
  };
  const altPayload = Uint8Array.from(multisig.utils.transactionMessageToMultisigTransactionMessageBytes({
    message: altInner, addressLookupTableAccounts: [altAccount], vaultPda,
  }));
  const altIntent: SignIntent = {
    action: "vault.create", multisig: multisigStr, vaultIndex: 0,
    transactionIndex: index.toString(), payloadHash: sha256Hex(altPayload),
  };
  assert.equal(await codeOf(svc.signProposal(multisigStr, altPrepared, altIntent)), "lookupTableNotAllowed");
  const altSigned = await svc.signProposal(multisigStr, altPrepared, altIntent, {
    lookupTables: { [altKey.toBase58()]: [recipient.toBase58()] },
  });
  assert.ok(altSigned.signature.length > 0);

  // 3. Buffer write evidence (`vaultMessage`) forwarded: refused without it, signed with it.
  const [bufferPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("multisig"), multisigPda.toBuffer(), Buffer.from("transaction_buffer"), agent.toBuffer(), Buffer.from([0])],
    multisig.PROGRAM_ID,
  );
  const bufIx = multisig.generated.createTransactionBufferCreateInstruction(
    { multisig: multisigPda, creator: agent, rentPayer: agent, transactionBuffer: bufferPda },
    {
      args: {
        bufferIndex: 0,
        vaultIndex: 0,
        finalBufferHash: [...createHash("sha256").update(payload).digest()],
        finalBufferSize: payload.length,
        buffer: payload,
      },
    },
  );
  const bufMsg = new TransactionMessage({ payerKey: agent, recentBlockhash: BLOCKHASH, instructions: [bufIx] }).compileToV0Message();
  const bufPrepared: PreparedTx = {
    txB64: Buffer.from(new VersionedTransaction(bufMsg).serialize()).toString("base64"),
    purpose: "buffer.step",
    multisig: multisigStr,
    transactionIndex: index.toString(),
    feePayer: key.address,
    requiredSigners: [key.address],
    squadsInstructions: ["transaction_buffer_create"],
    preludePrograms: [],
    computeUnitLimit: 0,
    lastValidBlockHeight: 1000,
  };
  const bufIntent: SignIntent = {
    action: "buffer.write", multisig: multisigStr, vaultIndex: 0,
    transactionIndex: index.toString(), payloadHash: sha256Hex(payload),
  };
  assert.equal(await codeOf(svc.signProposal(multisigStr, bufPrepared, bufIntent)), "innerMessageMalformed");
  const bufSigned = await svc.signProposal(multisigStr, bufPrepared, bufIntent, { vaultMessage: payload });
  assert.ok(bufSigned.signature.length > 0);
});

test("AG-8: default key directory is git-ignored and fromEnv refuses writing inside a git repository unless configured", async () => {
  const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
  const ignored = execFileSync("git", ["check-ignore", "apps/server/state/agent-keys/x.json", "state/agent-keys/x.json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.match(ignored, /apps\/server\/state\/agent-keys\/x\.json/);
  assert.match(ignored, /state\/agent-keys\/x\.json/);

  const secretText = randomBytes(32).toString("base64");
  const root = tempRoot();

  // Normal git checkout (.git directory with HEAD) refuses default path and does not create state/agent-keys.
  const repoDir = join(root, "checkout");
  const nestedCwd = join(repoDir, "apps", "server");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(nestedCwd, { recursive: true });
  assert.equal(await codeOf(() => AgentKeyService.fromEnv({ AGENT_KEY_SECRET: secretText }, { cwd: nestedCwd })), "storeInRepo");
  assert.equal(existsSync(join(nestedCwd, "state")), false);

  // Also refuses the live repository checkout itself when AGENT_KEYS_DIR is omitted.
  assert.equal(await codeOf(() => AgentKeyService.fromEnv({ AGENT_KEY_SECRET: secretText }, { cwd: repoRoot })), "storeInRepo");

  // Git worktree (.git file) also refuses default path.
  const wtDir = join(root, "worktree");
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtDir, ".git"), "gitdir: /tmp/example\n");
  assert.equal(await codeOf(() => AgentKeyService.fromEnv({ AGENT_KEY_SECRET: secretText }, { cwd: wtDir })), "storeInRepo");

  // Explicitly configured AGENT_KEYS_DIR succeeds even inside a git checkout.
  const explicitDir = join(repoDir, "state", "agent-keys");
  const configured = AgentKeyService.fromEnv({ AGENT_KEY_SECRET: secretText, AGENT_KEYS_DIR: explicitDir }, { cwd: nestedCwd });
  configured.create(futureSquadron().multisig);
  assert.equal(configured.list().length, 1);

  // Outside any git repository, the default directory works cleanly.
  const standaloneDir = join(root, "standalone");
  mkdirSync(standaloneDir, { recursive: true });
  const standalone = AgentKeyService.fromEnv({ AGENT_KEY_SECRET: secretText }, { cwd: standaloneDir });
  standalone.create(futureSquadron().multisig);
  assert.equal(standalone.list().length, 1);
  assert.equal(existsSync(join(standaloneDir, "state", "agent-keys")), true);
});
