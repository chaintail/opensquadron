import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, createTransferCheckedInstruction, createTransferInstruction } from "@solana/spl-token";
import { decodeInstruction, createDecoderRegistry } from "./index.ts";
import type { Ix } from "@opensquadron/contracts";

function toIx(ix: { programId: PublicKey; keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[]; data: Buffer }): Ix {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: ix.data.toString("base64"),
  };
}

test("Token-2022 transfer with non-signer or writable extra accounts (TransferHook CPI) fails closed to UNKNOWN_PROGRAM", () => {
  const source = Keypair.generate().publicKey;
  const dest = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const hookProgram = Keypair.generate().publicKey;
  const hookAccount = Keypair.generate().publicKey;

  const baseChecked = createTransferCheckedInstruction(source, mint, dest, owner, 1_000_000n, 6, [], TOKEN_2022_PROGRAM_ID);
  const hookedChecked = toIx(baseChecked);
  hookedChecked.keys.push({ pubkey: hookProgram.toBase58(), isSigner: false, isWritable: false });
  hookedChecked.keys.push({ pubkey: hookAccount.toBase58(), isSigner: false, isWritable: true });

  const checkedRes = decodeInstruction(hookedChecked);
  assert.equal(checkedRes.actions[0]?.kind, "unknown");
  assert.ok(checkedRes.flags.some(f => f.code === "UNKNOWN_PROGRAM"));

  const writableExtraSigner = toIx(baseChecked);
  writableExtraSigner.keys.push({ pubkey: hookAccount.toBase58(), isSigner: true, isWritable: true });
  const writableRes = decodeInstruction(writableExtraSigner);
  assert.equal(writableRes.actions[0]?.kind, "unknown");
  assert.ok(writableRes.flags.some(f => f.code === "UNKNOWN_PROGRAM"));

  const baseUnchecked = createTransferInstruction(source, dest, owner, 500n, [], TOKEN_2022_PROGRAM_ID);
  const hookedUnchecked = toIx(baseUnchecked);
  hookedUnchecked.keys.push({ pubkey: hookProgram.toBase58(), isSigner: false, isWritable: false });
  const uncheckedRes = decodeInstruction(hookedUnchecked, {
    tokenAccounts: new Map([[source.toBase58(), { mint: mint.toBase58(), decimals: 6 }]]),
  });
  assert.equal(uncheckedRes.actions[0]?.kind, "unknown");
  assert.ok(uncheckedRes.flags.some(f => f.code === "UNKNOWN_PROGRAM"));

  // Classic SPL Token multisig extra accounts remain unaffected.
  const classic = toIx(createTransferCheckedInstruction(source, mint, dest, owner, 1_000_000n, 6, [Keypair.generate().publicKey], TOKEN_PROGRAM_ID));
  const classicRes = decodeInstruction(classic);
  assert.equal(classicRes.actions[0]?.kind, "transfer");
  assert.deepEqual(classicRes.flags, []);
});

test("System CreateAccount targeting a 0-lamport vault or squadron key with non-system owner raises VAULT_TAKEOVER", () => {
  const payer = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const attackerProgram = Keypair.generate().publicKey;

  const createIx = toIx(SystemProgram.createAccount({
    fromPubkey: payer,
    newAccountPubkey: vault,
    lamports: 1_000_000,
    space: 64,
    programId: attackerProgram,
  }));

  const res = decodeInstruction(createIx, { vault: vault.toBase58() });
  assert.equal(res.actions[0]?.kind, "system.takeover");
  assert.ok(res.flags.some(f => f.code === "VAULT_TAKEOVER"));

  // Creating a fresh non-vault account remains an ordinary account.create.
  const normalRes = decodeInstruction(createIx, { vault: Keypair.generate().publicKey.toBase58() });
  assert.equal(normalRes.actions[0]?.kind, "account.create");
  assert.deepEqual(normalRes.flags, []);
});

test("Phoenix decoders in createDecoderRegistry accept writable-promoted Squads vault signers", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const casesPath = resolve(import.meta.dirname, "../../../vectors/out/decode-phoenix/ix.json");
  const doc = JSON.parse(readFileSync(casesPath, "utf8")) as { cases: { name: string; input: Ix; expected: { kind: string } }[] };
  const registry = createDecoderRegistry();
  let checked = 0;
  for (const c of doc.cases) {
    if (!c.expected || c.expected.kind === "unknown") continue;
    // Skip standalone SPL Token Approve vectors: compiled Squads VaultTransactions intentionally
    // keep Approve as token.authority + TOKEN_DELEGATE_OR_CLOSE until verified at sequence level.
    if (c.input.programId === TOKEN_PROGRAM_ID.toBase58()) continue;
    if (!c.input.keys.some(k => k.isSigner && !k.isWritable)) continue;
    const promoted: Ix = {
      ...c.input,
      keys: c.input.keys.map(k => (k.isSigner ? { ...k, isWritable: true } : k)),
    };
    const res = registry.decode(promoted);
    assert.equal(res.actions[0]?.kind, c.expected.kind, `compiled writable-signer promotion failed for ${c.name}`);
    checked++;
  }
  assert.ok(checked >= 3, `expected at least 3 Phoenix cases with readonly vault signers, checked ${checked}`);
});
