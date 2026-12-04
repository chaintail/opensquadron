/**
 * AGT-04 acceptance: a forged vote and a config create are refused before signing; the key file is
 * unreadable without the server secret; a paused agent signs nothing. Every key here is generated in
 * the test; the chain is the testkit SVM with the Squads program.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { isTxRefusedError } from "@opensquadron/txcheck";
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
