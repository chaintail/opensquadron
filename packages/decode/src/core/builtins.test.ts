import assert from "node:assert/strict";
import { test } from "node:test";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { DecodedActionSchema, IxSchema, RiskFlagSchema } from "@opensquadron/contracts";
import type { Ix } from "@opensquadron/contracts";
import { decodeInstruction, decodeInstructions, describe } from "@opensquadron/decode";
import phoenixIx from "@opensquadron/vectors/out/decode-phoenix/ix.json" with { type: "json" };
import phoenixSeq from "@opensquadron/vectors/out/decode-phoenix/withdraw-approval.json" with { type: "json" };

const vectorNamed = (name: string): Ix => {
  const entry = phoenixIx.cases.find((c) => c.name === name);
  assert.ok(entry, `missing decode-phoenix vector ${name}`);
  return IxSchema.parse(entry.input);
};

test("core registry decodes all 40 decode-phoenix single vectors identically with schema and wording checks", () => {
  assert.equal(phoenixIx.cases.length, 40);
  for (const vector of phoenixIx.cases) {
    const ix = IxSchema.parse(vector.input);
    const result = decodeInstruction(ix);
    assert.deepEqual(result.actions, [vector.expected], `actions mismatch: ${vector.name}`);
    assert.deepEqual(result.flags, vector.expectedFlags, `flags mismatch: ${vector.name}`);
    for (const action of result.actions) DecodedActionSchema.parse(action);
    for (const flag of result.flags) RiskFlagSchema.parse(flag);
    assert.ok(describe(result.actions[0]!).title.length > 0, `wording title: ${vector.name}`);
  }
});

test("Phoenix withdrawal proposal decodes as perp.collateral withdraw without TOKEN_DELEGATE_OR_CLOSE", () => {
  const withdrawCase = phoenixSeq.cases.find((c) => c.name === "withdraw_with_pinned_ember_approval");
  assert.ok(withdrawCase);
  const inputs = withdrawCase.inputs.map((ix) => IxSchema.parse(ix));
  const result = decodeInstructions(inputs);
  assert.deepEqual(result.flags, []);
  assert.equal(result.actions.length, 3);
  for (const action of result.actions) {
    assert.equal(action.kind, "perp.collateral");
    if (action.kind === "perp.collateral") {
      assert.equal(action.venue, "phoenix");
      assert.equal(action.direction, "withdraw");
      assert.equal(action.amount, "5.001468");
    }
  }
});

test("non-Ember delegates, wrong token accounts, Token-2022, zero amounts and bad ApproveChecked keep TOKEN_DELEGATE_OR_CLOSE", () => {
  const otherDelegateCase = phoenixSeq.cases.find((c) => c.name === "withdraw_with_other_delegate_raises_flag")!;
  const otherResult = decodeInstructions(otherDelegateCase.inputs.map((ix) => IxSchema.parse(ix)));
  assert.deepEqual(otherResult.actions, otherDelegateCase.expectedActions);
  assert.deepEqual(otherResult.flags, otherDelegateCase.expectedFlags);

  const wrongAtaCase = phoenixSeq.cases.find((c) => c.name === "withdraw_approving_usdc_ata_raises_flag")!;
  const wrongAtaResult = decodeInstructions(wrongAtaCase.inputs.map((ix) => IxSchema.parse(ix)));
  assert.deepEqual(wrongAtaResult.actions, wrongAtaCase.expectedActions);
  assert.deepEqual(wrongAtaResult.flags, wrongAtaCase.expectedFlags);

  const pinnedApprove = vectorNamed("approve_ember_state_x1b");
  const vault = pinnedApprove.keys[2]!.pubkey;
  const phxAta = pinnedApprove.keys[0]!.pubkey;
  const emberState = pinnedApprove.keys[1]!.pubkey;
  const canonicalMint = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A";
  const usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

  // Token-2022 approval never bypasses TOKEN_DELEGATE_OR_CLOSE.
  const token2022Approve = decodeInstruction({ ...pinnedApprove, programId: TOKEN_2022_PROGRAM_ID.toBase58() });
  assert.equal(token2022Approve.actions[0]!.kind, "token.authority");
  assert.deepEqual(token2022Approve.flags.map((f) => f.code), ["TOKEN_DELEGATE_OR_CLOSE"]);

  // Zero-amount approval raises TOKEN_DELEGATE_OR_CLOSE.
  const zeroData = new Uint8Array(9);
  zeroData[0] = 4;
  const zeroApprove = decodeInstruction({ ...pinnedApprove, dataB64: Buffer.from(zeroData).toString("base64") });
  assert.equal(zeroApprove.actions[0]!.kind, "token.authority");
  assert.deepEqual(zeroApprove.flags.map((f) => f.code), ["TOKEN_DELEGATE_OR_CLOSE"]);

  const makeChecked = (mint: string, decimals: number): Ix => {
    const data = Buffer.alloc(10);
    data[0] = 13;
    data.writeBigUInt64LE(5_001_468n, 1);
    data[9] = decimals;
    return {
      programId: TOKEN_PROGRAM_ID.toBase58(),
      keys: [
        { pubkey: phxAta, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: emberState, isSigner: false, isWritable: false },
        { pubkey: vault, isSigner: true, isWritable: false },
      ],
      dataB64: data.toString("base64"),
    };
  };

  // Valid ApproveChecked to pinned Ember state decodes cleanly.
  const checkedOk = decodeInstruction(makeChecked(canonicalMint, 6));
  assert.equal(checkedOk.actions[0]!.kind, "perp.collateral");
  assert.deepEqual(checkedOk.flags, []);

  // Context metadata disagreeing on decimals fails closed to unknown.
  const checkedBadCtx = decodeInstruction(makeChecked(canonicalMint, 6), {
    assets: new Map([[canonicalMint, { mint: canonicalMint, symbol: "phUSD", decimals: 9 }]]),
  });
  assert.equal(checkedBadCtx.actions[0]!.kind, "unknown");
  assert.deepEqual(checkedBadCtx.flags.map((f) => f.code), ["UNKNOWN_PROGRAM"]);

  // Wrong mint or wrong decimals still raise TOKEN_DELEGATE_OR_CLOSE.
  for (const bad of [makeChecked(usdcMint, 6), makeChecked(canonicalMint, 9)]) {
    const res = decodeInstruction(bad);
    assert.equal(res.actions[0]!.kind, "token.authority");
    assert.deepEqual(res.flags.map((f) => f.code), ["TOKEN_DELEGATE_OR_CLOSE"]);
  }
});

test("Phoenix core decoders fail closed on truncated/extended bytes and tampered accounts, and run without Buffer", () => {
  const targets = [
    "ember_deposit_five_usdc",
    "ember_withdraw_x1b",
    "deposit_funds_five_usdc",
    "withdraw_funds_x1b",
    "sol_short_open_x1b",
    "sol_market_order_multi_arena",
  ];
  for (const name of targets) {
    const ix = vectorNamed(name);
    const raw = Buffer.from(ix.dataB64, "base64");
    for (const mutated of [raw.subarray(0, raw.length - 1), Buffer.concat([raw, Buffer.from([0])])]) {
      const res = decodeInstruction({ ...ix, dataB64: mutated.toString("base64") });
      assert.equal(res.actions[0]!.kind, "unknown", `${name} length check`);
      assert.deepEqual(res.flags.map((f) => f.code), ["UNKNOWN_PROGRAM"]);
    }
    const flipped = ix.keys.map((k, idx) => (idx === 0 ? { ...k, isSigner: !k.isSigner } : k));
    assert.equal(decodeInstruction({ ...ix, keys: flipped }).actions[0]!.kind, "unknown", `${name} privilege check`);
  }

  // Runs without Node Buffer global (browser compatibility).
  const sampleIxs = [
    vectorNamed("approve_ember_state_x1b"),
    vectorNamed("withdraw_funds_x1b"),
    vectorNamed("ember_withdraw_x1b"),
    vectorNamed("sol_short_open_x1b"),
  ];
  const expected = decodeInstructions(sampleIxs);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer")!;
  Reflect.deleteProperty(globalThis, "Buffer");
  try {
    assert.deepEqual(decodeInstructions(sampleIxs), expected);
  } finally {
    Object.defineProperty(globalThis, "Buffer", descriptor);
  }
});
