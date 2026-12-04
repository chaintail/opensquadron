import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, StakeProgram,
  SystemProgram, TransactionInstruction, VoteProgram,
} from "@solana/web3.js";
import {
  AuthorityType, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
  createTransferInstruction, createTransferCheckedInstruction, createApproveInstruction,
  createApproveCheckedInstruction, createSetAuthorityInstruction, createCloseAccountInstruction,
  createAssociatedTokenAccountInstruction, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccountInstruction, createInitializeAccount2Instruction, createInitializeAccount3Instruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { DecodedActionSchema, RiskFlagSchema, ProposalViewSchema } from "@opensquadron/contracts";
import type { AssetRef, Ix } from "@opensquadron/contracts";
import messages from "@opensquadron/vectors/out/squads/message.json" with { type: "json" };
import proposalFixtures from "@opensquadron/contracts/fixtures/core/proposals.json" with { type: "json" };
import {
  createDecoderRegistry, decodeInstruction, decodeInstructions, decodeStoredMessage,
  decompileStoredMessage, parseStoredMessage, DecoderRegistry,
} from "@opensquadron/decode";

const vault = new PublicKey(messages.cases[0]!.input.vault);
const proposals = proposalFixtures.map(proposal => ProposalViewSchema.parse(proposal));
const recipient = new PublicKey(messages.cases[0]!.input.instructions[0]!.accounts[1]!.pubkey);
const mint = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const usdc: AssetRef = { mint: mint.toBase58(), symbol: "USDC", decimals: 6 };
const context = { assets: new Map([[mint.toBase58(), usdc]]), tokenAccounts: new Map([[vault.toBase58(), usdc]]) };
const memoProgram = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const ix = (instruction: TransactionInstruction): Ix => ({
  programId: instruction.programId.toBase58(),
  keys: instruction.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })),
  dataB64: instruction.data.toString("base64"),
});
const tablesFor = (vector: typeof messages.cases[number]) => vector.input.lookupTables.map(table =>
  new AddressLookupTableAccount({ key: new PublicKey(table.key), state: {
    addresses: table.addresses.map(key => new PublicKey(key)), deactivationSlot: BigInt(table.deactivationSlot),
    lastExtendedSlot: table.lastExtendedSlot, lastExtendedSlotStartIndex: table.lastExtendedSlotStartIndex,
  } }));
const schemaCheck = (result: ReturnType<typeof decodeInstruction>) => {
  for (const action of result.actions) DecodedActionSchema.parse(action);
  for (const flag of result.flags) RiskFlagSchema.parse(flag);
  return result;
};

for (const vector of messages.cases) {
  test(`message.json ${vector.name}: Borsh and compact bytes resolve every key, program and privilege`, () => {
    const lookupTables = tablesFor(vector);
    const expected = vector.expected.resolvedInstructions.map(instruction => ({
      programId: instruction.programId, keys: instruction.accounts,
      dataB64: Buffer.from(instruction.dataHex, "hex").toString("base64"),
    }));
    for (const encoding of ["borsh", "compact"] as const) {
      const bytes = Buffer.from(encoding === "borsh" ? vector.expected.storedBorshHex : vector.expected.compactHex, "hex");
      const actual = decompileStoredMessage(bytes, { encoding, lookupTables });
      assert.deepEqual(actual, expected);
      const parsed = parseStoredMessage(bytes, encoding);
      assert.deepEqual({ ...parsed, accountKeys: parsed.accountKeys.map(k => k.toBase58()),
        instructions: parsed.instructions.map(i => ({ ...i, accountIndexes: Array.from(i.accountIndexes), data: Array.from(i.data) })),
        addressTableLookups: parsed.addressTableLookups.map(t => ({ ...t, accountKey: t.accountKey.toBase58(), writableIndexes: Array.from(t.writableIndexes), readonlyIndexes: Array.from(t.readonlyIndexes) })),
      }, vector.expected.message);
      const result = schemaCheck(decodeStoredMessage(bytes, { encoding, lookupTables }));
      assert.equal(result.actions.length, expected.length);
      if (vector.name !== "transfer_no_lookup") assert.equal(result.flags.filter(f => f.code === "UNKNOWN_PROGRAM").length, expected.length);
    }
  });
}

test("message.json lookup-loaded program ID resolves through the registry", () => {
  const vector = messages.cases.find(v => v.name === "one_lookup_program_loaded")!;
  assert.ok(vector.expected.message.instructions[0]!.programIdIndex >= vector.expected.message.accountKeys.length);
  const program = vector.expected.resolvedInstructions[0]!.programId;
  const registry = createDecoderRegistry().register(program, () => ({ actions: [{ kind: "memo", detail: "Resolved program" }], flags: [] }));
  assert.equal(decodeStoredMessage(Buffer.from(vector.expected.storedBorshHex, "hex"), { lookupTables: tablesFor(vector), registry }).actions[0]!.kind, "memo");
});

test("lookup resolution refuses missing tables, duplicate tables and out-of-range lookup indices", () => {
  const vector = messages.cases.find(v => v.name === "one_lookup_program_loaded")!;
  const message = parseStoredMessage(Buffer.from(vector.expected.storedBorshHex, "hex"));
  assert.throws(() => decompileStoredMessage(message), /Missing lookup table/);
  const tables = tablesFor(vector);
  assert.throws(() => decompileStoredMessage(message, { lookupTables: [...tables, ...tables] }), /Duplicate lookup/);
  message.addressTableLookups[0]!.readonlyIndexes[0] = 255;
  assert.throws(() => decompileStoredMessage(message, { lookupTables: tables }), /Invalid lookup index/);
});

test("invalid headers and account/program indices never yield a partial decode", () => {
  const bytes = Buffer.from(messages.cases[0]!.expected.storedBorshHex, "hex");
  for (const patch of [
    (m: ReturnType<typeof parseStoredMessage>) => { m.numSigners = m.accountKeys.length + 1; },
    (m: ReturnType<typeof parseStoredMessage>) => { m.numWritableSigners = m.numSigners + 1; },
    (m: ReturnType<typeof parseStoredMessage>) => { m.numWritableNonSigners = m.accountKeys.length; },
    (m: ReturnType<typeof parseStoredMessage>) => { m.instructions[0]!.programIdIndex = 255; },
    (m: ReturnType<typeof parseStoredMessage>) => { m.instructions[0]!.accountIndexes[0] = 255; },
  ]) {
    const message = parseStoredMessage(bytes); patch(message);
    assert.throws(() => decompileStoredMessage(message), /Invalid/);
  }
});

test("every truncated message, hostile vector count and trailing data fails before decoding", () => {
  const bytes = Buffer.from(messages.cases[1]!.expected.storedBorshHex, "hex");
  for (let length = 0; length < bytes.length; length++) assert.throws(() => parseStoredMessage(bytes.subarray(0, length)));
  const hostile = Buffer.from(bytes); hostile.writeUInt32LE(0xffffffff, 3);
  assert.throws(() => parseStoredMessage(hostile), /exceeds remaining/);
  assert.throws(() => parseStoredMessage(Buffer.concat([bytes, Buffer.from([0])])), /Trailing bytes/);
});

test("contract fixtures: SOL transfer, memo, delegate, budget, takeover and raw unknown", () => {
  for (const proposal of proposals) ProposalViewSchema.parse(proposal);
  const transfer = proposals[1]!.actions.find(a => a.kind === "transfer")!;
  assert.equal(transfer.kind, "transfer");
  if (transfer.kind !== "transfer") throw new Error("Fixture action kind");
  assert.deepEqual(schemaCheck(decodeInstruction(ix(SystemProgram.transfer({ fromPubkey: new PublicKey(transfer.from), toPubkey: new PublicKey(transfer.to), lamports: 12500000000n })))).actions, [transfer]);
  const memo = proposals[1]!.actions.find(a => a.kind === "memo")!;
  if (memo.kind !== "memo") throw new Error("Fixture action kind");
  assert.deepEqual(decodeInstruction(ix(new TransactionInstruction({ programId: memoProgram, keys: [], data: Buffer.from(memo.detail) }))).actions, [memo]);
  const delegate = proposals[2]!.actions[0]!;
  if (delegate.kind !== "token.authority" || !delegate.to) throw new Error("Fixture action kind");
  const approved = schemaCheck(decodeInstruction(ix(createApproveInstruction(new PublicKey(delegate.account), new PublicKey(delegate.to), vault, 18446744073709551615n))));
  assert.deepEqual(approved.actions, [delegate]);
  assert.equal(approved.flags[0]!.code, proposals[2]!.flags[0]!.code);
  const budget = proposals[3]!.actions.find(a => a.kind === "compute.budget")!;
  assert.deepEqual(decodeInstruction(ix(ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }))).actions, [budget]);
  const takeover = proposals[6]!.actions[0]!;
  if (takeover.kind !== "system.takeover" || !takeover.to) throw new Error("Fixture action kind");
  const assigned = schemaCheck(decodeInstruction(ix(SystemProgram.assign({ accountPubkey: new PublicKey(takeover.account), programId: new PublicKey(takeover.to) }))));
  assert.deepEqual(assigned.actions, [takeover]);
  assert.equal(assigned.flags[0]!.code, "VAULT_TAKEOVER");
  const raw = proposals[6]!.actions[1]!;
  if (raw.kind !== "unknown") throw new Error("Fixture action kind");
  const decoded = schemaCheck(decodeInstruction({ programId: raw.programId, keys: raw.accounts, dataB64: Buffer.from(raw.dataHex, "hex").toString("base64") }));
  assert.deepEqual(decoded.actions, [raw]);
  assert.equal(decoded.flags[0]!.code, "UNKNOWN_PROGRAM");
});

test("contract fixture ATA description uses verified symbol metadata", () => {
  const action = proposals[4]!.actions.find(a => a.kind === "token.account.create")!;
  if (action.kind !== "token.account.create") throw new Error("Fixture action kind");
  const swap = proposals[4]!.actions.find(a => a.kind === "swap")!;
  if (swap.kind !== "swap") throw new Error("Fixture action kind");
  const owner = new PublicKey(action.detail.split(" owned by ")[1]!);
  const asset = swap.buy;
  const ata = getAssociatedTokenAddressSync(new PublicKey(asset.mint), owner, true);
  assert.deepEqual(schemaCheck(decodeInstruction(ix(createAssociatedTokenAccountInstruction(vault, ata, owner, new PublicKey(asset.mint))), { assets: new Map([[asset.mint, asset]]) })).actions, [action]);
});

for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
  test(`${program}: checked and unchecked transfers preserve u64 precision`, () => {
    const raw = 18446744073709551615n;
    for (const instruction of [createTransferInstruction(vault, recipient, vault, raw, [], program), createTransferCheckedInstruction(vault, mint, recipient, vault, raw, 6, [], program)]) {
      const result = schemaCheck(decodeInstruction(ix(instruction), context));
      assert.deepEqual(result.actions, [{ kind: "transfer", asset: usdc, from: vault.toBase58(), to: recipient.toBase58(), amount: "18446744073709.551615" }]);
      assert.deepEqual(result.flags, []);
    }
    const missing = decodeInstruction(ix(createTransferInstruction(vault, recipient, vault, raw, [], program)));
    assert.equal(missing.actions[0]!.kind, "unknown");
    const checked = ix(createTransferCheckedInstruction(vault, mint, recipient, vault, raw, 9, [], program));
    assert.equal(decodeInstruction(checked, context).actions[0]!.kind, "unknown");
  });

  test(`${program}: delegates, authority changes, removal and close always carry danger flags`, () => {
    for (const instruction of [createApproveInstruction(vault, recipient, vault, 1n, [], program), createApproveCheckedInstruction(vault, mint, recipient, vault, 1n, 6, [], program)]) {
      const result = schemaCheck(decodeInstruction(ix(instruction)));
      assert.deepEqual(result.actions, [{ kind: "token.authority", op: "approve", account: vault.toBase58(), to: recipient.toBase58() }]);
      assert.equal(result.flags[0]!.code, "TOKEN_DELEGATE_OR_CLOSE");
    }
    for (const to of [recipient, null]) {
      const result = schemaCheck(decodeInstruction(ix(createSetAuthorityInstruction(vault, vault, AuthorityType.AccountOwner, to, [], program))));
      assert.deepEqual(result.actions, [{ kind: "token.authority", op: "setAuthority", account: vault.toBase58(), ...(to ? { to: to.toBase58() } : {}) }]);
      assert.equal(result.flags[0]!.code, "AUTHORITY_CHANGE");
    }
    const closed = schemaCheck(decodeInstruction(ix(createCloseAccountInstruction(vault, recipient, vault, [], program))));
    assert.deepEqual(closed.actions, [{ kind: "token.authority", op: "closeAccount", account: vault.toBase58(), to: recipient.toBase58() }]);
    assert.equal(closed.flags[0]!.code, "TOKEN_DELEGATE_OR_CLOSE");
  });

  test(`${program}: token account initialization and ATA create/idempotent`, () => {
    for (const instruction of [createInitializeAccountInstruction(recipient, mint, vault, program), createInitializeAccount2Instruction(recipient, mint, vault, program), createInitializeAccount3Instruction(recipient, mint, vault, program)]) {
      assert.equal(schemaCheck(decodeInstruction(ix(instruction))).actions[0]!.kind, "token.account.create");
    }
    const ata = getAssociatedTokenAddressSync(mint, vault, true, program);
    for (const instruction of [createAssociatedTokenAccountInstruction(vault, ata, vault, mint, program), createAssociatedTokenAccountIdempotentInstruction(vault, ata, vault, mint, program)]) {
      assert.equal(schemaCheck(decodeInstruction(ix(instruction))).actions[0]!.kind, "token.account.create");
      const malformed = ix(instruction); malformed.keys[1]!.pubkey = recipient.toBase58();
      assert.equal(decodeInstruction(malformed).actions[0]!.kind, "unknown");
    }
  });
}

test("SOL u64 amounts and transfers with seed remain exact", () => {
  const result = decodeInstruction(ix(SystemProgram.transfer({ fromPubkey: vault, toPubkey: recipient, lamports: 18446744073709551615n })));
  assert.equal(result.actions[0]!.kind === "transfer" && result.actions[0]!.amount, "18446744073.709551615");
  const seeded = decodeInstruction(ix(SystemProgram.transfer({ fromPubkey: vault, basePubkey: recipient, toPubkey: mint, lamports: 1n, seed: "treasury", programId: SystemProgram.programId })));
  assert.deepEqual(seeded.actions, [{ kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: vault.toBase58(), to: mint.toBase58(), amount: "0.000000001" }]);
});

test("assign and allocate detect takeovers, including seeded variants, and leave no-ops unflagged", () => {
  for (const instruction of [
    SystemProgram.assign({ accountPubkey: vault, programId: mint }),
    SystemProgram.allocate({ accountPubkey: vault, space: 1 }),
    SystemProgram.assign({ accountPubkey: vault, basePubkey: recipient, seed: "treasury", programId: mint }),
    SystemProgram.allocate({ accountPubkey: vault, basePubkey: recipient, seed: "treasury", space: 1, programId: mint }),
  ]) assert.equal(schemaCheck(decodeInstruction(ix(instruction))).flags[0]!.code, "VAULT_TAKEOVER");
  for (const instruction of [SystemProgram.assign({ accountPubkey: vault, programId: SystemProgram.programId }), SystemProgram.allocate({ accountPubkey: vault, space: 0 })]) {
    assert.deepEqual(decodeInstruction(ix(instruction)).flags, []);
  }
});

test("account creation carries rent and owner without floating point", () => {
  for (const instruction of [
    SystemProgram.createAccount({ fromPubkey: vault, newAccountPubkey: recipient, lamports: 18200000, space: 100, programId: mint }),
    SystemProgram.createAccountWithSeed({ fromPubkey: vault, newAccountPubkey: recipient, basePubkey: vault, seed: "treasury", lamports: 18200000, space: 100, programId: mint }),
  ]) assert.deepEqual(schemaCheck(decodeInstruction(ix(instruction))).actions, [{ kind: "account.create", detail: `Create account ${recipient}, 0.0182 SOL rent, owner ${mint}` }]);
});

test("nonce instructions retain raw bytes and NONCE_USE", () => {
  const advance = ix(SystemProgram.nonceAdvance({ noncePubkey: recipient, authorizedPubkey: vault }));
  const withdraw = ix(SystemProgram.nonceWithdraw({ noncePubkey: recipient, authorizedPubkey: vault, toPubkey: mint, lamports: 5 }));
  const init = ix(SystemProgram.nonceInitialize({ noncePubkey: recipient, authorizedPubkey: vault }));
  const authorize = ix(SystemProgram.nonceAuthorize({ noncePubkey: recipient, authorizedPubkey: vault, newAuthorizedPubkey: mint }));
  const upgrade = ix(new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [{ pubkey: recipient, isSigner: false, isWritable: true }],
    data: Buffer.from([12, 0, 0, 0]),
  }));
  for (const [instruction, op] of [
    [advance, "Advance Nonce"],
    [withdraw, "Withdraw From Nonce"],
    [init, "Initialize Nonce"],
    [authorize, "Authorize Nonce"],
    [upgrade, "Upgrade Nonce"],
  ] as const) {
    const result = schemaCheck(decodeInstruction(instruction));
    assert.equal(result.actions[0]!.kind, "unknown");
    assert.deepEqual(result.flags.map(f => f.code), ["UNKNOWN_PROGRAM", "NONCE_USE"]);
    assert.equal(result.flags[0]!.evidence.reason, "unsupportedOrMalformedInstruction");
    assert.equal(result.flags[1]!.evidence.op, op);
  }
  const trailingAdvance = { ...advance, dataB64: Buffer.concat([Buffer.from(advance.dataB64, "base64"), Buffer.from([0])]).toString("base64") };
  assert.deepEqual(decodeInstruction(trailingAdvance).flags.map(f => f.code), ["UNKNOWN_PROGRAM"]);
});

test("trailing bytes, SetAuthority > 3, invalid seeds, missing seed keys and duplicate stored keys fail closed", () => {
  const transfer = ix(SystemProgram.transfer({ fromPubkey: vault, toPubkey: recipient, lamports: 1n }));
  const trailingSys = { ...transfer, dataB64: Buffer.concat([Buffer.from(transfer.dataB64, "base64"), Buffer.from([0xaa])]).toString("base64") };
  assert.equal(decodeInstruction(trailingSys).actions[0]!.kind, "unknown");

  const cb = ix(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }));
  const trailingCb = { ...cb, dataB64: Buffer.concat([Buffer.from(cb.dataB64, "base64"), Buffer.from([0xbb])]).toString("base64") };
  assert.equal(decodeInstruction(trailingCb).actions[0]!.kind, "unknown");

  for (const program of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const setAuth = ix(createSetAuthorityInstruction(vault, vault, AuthorityType.AccountOwner, recipient, [], program));
    for (const badType of [4, 8, 255]) {
      const patched = Buffer.from(setAuth.dataB64, "base64");
      patched[1] = badType;
      const res = decodeInstruction({ ...setAuth, dataB64: patched.toString("base64") });
      assert.equal(res.actions[0]!.kind, "unknown");
      assert.deepEqual(res.flags.map(f => f.code), ["UNKNOWN_PROGRAM"]);
    }
  }

  const longSeed = Buffer.alloc(33, 0x61);
  const badUtf8 = Buffer.from([0xff, 0xfe]);
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; };
  const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n, 0); return b; };
  for (const seedBytes of [longSeed, badUtf8]) {
    const data = Buffer.concat([u32(10), recipient.toBuffer(), u64(BigInt(seedBytes.length)), seedBytes, mint.toBuffer()]);
    const badSeedIx = ix(new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [{ pubkey: vault, isSigner: false, isWritable: true }, { pubkey: recipient, isSigner: true, isWritable: false }],
      data,
    }));
    assert.equal(decodeInstruction(badSeedIx).actions[0]!.kind, "unknown");
  }
  const allocWithSeed = ix(SystemProgram.allocate({ accountPubkey: vault, basePubkey: recipient, seed: "ok", space: 10, programId: mint }));
  assert.equal(decodeInstruction({ ...allocWithSeed, keys: allocWithSeed.keys.slice(0, 1) }).actions[0]!.kind, "unknown");
  const assignWithSeed = ix(SystemProgram.assign({ accountPubkey: vault, basePubkey: recipient, seed: "ok", programId: mint }));
  assert.equal(decodeInstruction({ ...assignWithSeed, keys: assignWithSeed.keys.slice(0, 1) }).actions[0]!.kind, "unknown");

  assert.throws(() => decompileStoredMessage({
    numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 0,
    accountKeys: [vault, vault], instructions: [], addressTableLookups: [],
  }), /Duplicate static account key/);
  const lutVector = messages.cases.find(v => v.name === "one_lookup_program_loaded")!;
  const lutMsg = parseStoredMessage(Buffer.from(lutVector.expected.storedBorshHex, "hex"));
  lutMsg.addressTableLookups.push(lutMsg.addressTableLookups[0]!);
  assert.throws(() => decompileStoredMessage(lutMsg, { lookupTables: tablesFor(lutVector) }), /Duplicate stored lookup table/);
});

test("ported stake, vote and loader authority warnings survive the contract adapter", () => {
  const loader = ix(new TransactionInstruction({ programId: new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }, { pubkey: vault, isSigner: true, isWritable: false }, { pubkey: recipient, isSigner: false, isWritable: false }],
    data: Buffer.from([4, 0, 0, 0]),
  }));
  for (const instruction of [
    ix(StakeProgram.authorize({ stakePubkey: mint, authorizedPubkey: vault, newAuthorizedPubkey: recipient, stakeAuthorizationType: { index: 1 } }).instructions[0]!),
    ix(VoteProgram.authorize({ votePubkey: mint, authorizedPubkey: vault, newAuthorizedPubkey: recipient, voteAuthorizationType: { index: 1 } }).instructions[0]!),
    loader,
  ]) {
    const result = schemaCheck(decodeInstruction(instruction));
    assert.ok(result.flags.some(f => f.code === "AUTHORITY_CHANGE"));
    assert.equal(result.actions[0]!.kind, "unknown");
  }
});

test("compute budget units, heap, loaded data and large priority prices", () => {
  for (const [instruction, detail] of [
    [ComputeBudgetProgram.requestHeapFrame({ bytes: 262144 }), "Heap frame 262144"],
    [ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }), "Compute unit limit 1400000"],
    [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 18446744073709551615n }), "Compute unit price 18446744073709551615"],
    [new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([4, 0, 0, 0, 1]) }), "Loaded accounts data size limit 16777216"],
  ] as const) assert.deepEqual(schemaCheck(decodeInstruction(ix(instruction))).actions, [{ kind: "compute.budget", detail }]);
});

test("both memo programs decode UTF-8; invalid UTF-8 is unknown", () => {
  for (const programId of [memoProgram, new PublicKey("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo")]) {
    assert.deepEqual(decodeInstruction(ix(new TransactionInstruction({ programId, keys: [], data: Buffer.from("Treasury ✈") }))).actions, [{ kind: "memo", detail: "Treasury ✈" }]);
    assert.equal(decodeInstruction(ix(new TransactionInstruction({ programId, keys: [], data: Buffer.from([255]) }))).flags[0]!.code, "UNKNOWN_PROGRAM");
  }
});

test("unsupported tags, malformed lengths, missing keys and Token-2022 extensions stay unknown", () => {
  const valid = ix(createTransferCheckedInstruction(vault, mint, recipient, vault, 1n, 6));
  for (const instruction of [
    { ...valid, dataB64: Buffer.from([255]).toString("base64") },
    { ...valid, keys: [] },
    { ...valid, dataB64: Buffer.from(valid.dataB64, "base64").subarray(0, 4).toString("base64") },
    { ...valid, programId: TOKEN_2022_PROGRAM_ID.toBase58(), dataB64: Buffer.from([26, 1, 0]).toString("base64") },
  ]) assert.equal(schemaCheck(decodeInstruction(instruction)).flags[0]!.code, "UNKNOWN_PROGRAM");
  assert.throws(() => decodeInstruction({ ...valid, dataB64: "%%%" }), /Invalid instruction base64/);
});

test("registry registration is isolated, rejects duplicates, and preserves instruction and flag order", () => {
  const instruction = ix(new TransactionInstruction({ programId: mint, keys: [], data: Buffer.from([1, 2, 3]) }));
  const registry = createDecoderRegistry().register(instruction.programId, () => ({ actions: [{ kind: "memo", detail: "Venue action" }], flags: [] }));
  assert.equal(decodeInstruction(instruction, {}, registry).actions[0]!.kind, "memo");
  assert.equal(decodeInstruction(instruction).actions[0]!.kind, "unknown");
  assert.throws(() => registry.register(instruction.programId, () => null), /already registered/);
  const throwing = new DecoderRegistry().register(instruction.programId, () => { throw new Error("Unsupported version"); });
  assert.equal(throwing.decode(instruction).flags[0]!.code, "UNKNOWN_PROGRAM");
  const takeover = ix(SystemProgram.assign({ accountPubkey: vault, programId: mint }));
  const result = schemaCheck(decodeInstructions([takeover, instruction]));
  assert.deepEqual(result.actions.map(a => a.kind), ["system.takeover", "unknown"]);
  assert.deepEqual(result.flags.map(f => f.code), ["VAULT_TAKEOVER", "UNKNOWN_PROGRAM"]);
});

test("core decoding runs without a Node Buffer global", () => {
  const ata = getAssociatedTokenAddressSync(mint, vault, true);
  const instructions = [
    ix(SystemProgram.transfer({ fromPubkey: vault, toPubkey: recipient, lamports: 1n })),
    ix(createTransferCheckedInstruction(vault, mint, recipient, vault, 1n, 6)),
    ix(createSetAuthorityInstruction(vault, vault, AuthorityType.AccountOwner, recipient)),
    ix(createAssociatedTokenAccountInstruction(vault, ata, vault, mint)),
    ix(ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 })),
    ix(new TransactionInstruction({ programId: memoProgram, keys: [], data: Buffer.from("Treasury ✈") })),
    ix(new TransactionInstruction({ programId: mint, keys: [], data: Buffer.from([1, 2, 3]) })),
  ];
  const vector = messages.cases[1]!;
  const bytes = new Uint8Array(Buffer.from(vector.expected.storedBorshHex, "hex"));
  const lookupTables = tablesFor(vector);
  const expected = decodeInstructions(instructions, context);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer")!;
  Reflect.deleteProperty(globalThis, "Buffer");
  try {
    assert.deepEqual(decodeInstructions(instructions, context), expected);
    assert.deepEqual(decompileStoredMessage(bytes, { lookupTables }), vector.expected.resolvedInstructions.map(instruction => ({
      programId: instruction.programId, keys: instruction.accounts,
      dataB64: btoa(String.fromCharCode(...instruction.dataHex.match(/../g)!.map(byte => Number.parseInt(byte, 16)))),
    })));
  } finally {
    Object.defineProperty(globalThis, "Buffer", descriptor);
  }
});
