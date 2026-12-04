import assert from "node:assert/strict";
import { test } from "node:test";
import { AssetRefSchema, DecodedActionSchema, IxSchema, RiskFlagSchema } from "@opensquadron/contracts";
import type { Ix } from "@opensquadron/contracts";
import { decodeInstruction, describe } from "@opensquadron/decode";
import system from "@opensquadron/vectors/out/decode-core/system.json" with { type: "json" };
import token from "@opensquadron/vectors/out/decode-core/token.json" with { type: "json" };
import token2022 from "@opensquadron/vectors/out/decode-core/token-2022.json" with { type: "json" };
import ata from "@opensquadron/vectors/out/decode-core/ata.json" with { type: "json" };
import memo from "@opensquadron/vectors/out/decode-core/memo.json" with { type: "json" };
import compute from "@opensquadron/vectors/out/decode-core/compute-budget.json" with { type: "json" };
import percolator from "@opensquadron/vectors/out/decode-percolator/ix.json" with { type: "json" };

const families = [system, token, token2022, ata, memo, compute];
const assets = (record: Record<string, unknown>) => new Map(Object.entries(record).map(([address, asset]) =>
  [address, AssetRefSchema.parse(asset)]));

for (const family of families) for (const vector of family.cases) {
  test(`F-05 ${family.family}/${vector.name}`, () => {
    const { instruction, context } = vector.input;
    const result = decodeInstruction(IxSchema.parse(instruction), {
      assets: assets(context.assets), tokenAccounts: assets(context.tokenAccounts),
    });
    assert.deepEqual(result.actions, vector.expected);
    result.actions.forEach(action => DecodedActionSchema.parse(action));
    result.flags.forEach(flag => RiskFlagSchema.parse(flag));
  });
}

for (const vector of percolator.cases) {
  test(`F-12 ${vector.name}: exact action and unchanged instruction envelope`, () => {
    const instruction = IxSchema.parse(vector.input);
    instruction.keys.forEach(Object.freeze);
    Object.freeze(instruction.keys);
    Object.freeze(instruction);
    const result = decodeInstruction(instruction);
    assert.deepEqual(result.actions, [vector.expected]);
    assert.deepEqual(instruction, vector.input);
    result.actions.forEach(action => DecodedActionSchema.parse(action));
    result.flags.forEach(flag => RiskFlagSchema.parse(flag));
    if (vector.expected.kind === "unknown") {
      assert.ok(result.flags.some(flag => flag.code === "UNKNOWN_PROGRAM"));
    } else {
      assert.deepEqual(result.flags, []);
      assert.ok(describe(result.actions[0]!).title.length > 0);
    }
  });
}

test("the independent corpora retain all 95 core vectors, 28 Percolator vectors and seven ops", () => {
  assert.equal(families.reduce((sum, family) => sum + family.cases.length, 0), 95);
  assert.equal(percolator.cases.length, 28);
  assert.deepEqual([...new Set(percolator.cases.map(c => c.parameters.op))].sort((a, b) => a - b), [5, 6, 7, 10, 11, 19, 23]);
});

const vectorNamed = (name: string): Ix => IxSchema.parse(percolator.cases.find(c => c.name === name)!.input);
const raw = (instruction: Ix): void => {
  const result = decodeInstruction(instruction);
  assert.deepEqual(result.actions, [{ kind: "unknown", programId: instruction.programId,
    accounts: instruction.keys, dataHex: Buffer.from(instruction.dataB64, "base64").toString("hex") }]);
  assert.ok(result.flags.some(flag => flag.code === "UNKNOWN_PROGRAM"));
};

test("Percolator rejects truncated/trailing data and changed account privileges", () => {
  for (const name of ["init_portfolio", "deposit_three_usdc", "withdraw_three_usdc", "bilateral_open",
    "close_to_other_recipient", "matcher_open_short", "matcher_close_long"]) {
    const instruction = vectorNamed(name);
    const bytes = Buffer.from(instruction.dataB64, "base64");
    for (let length = 0; length < bytes.length; length++) raw({ ...instruction, dataB64: bytes.subarray(0, length).toString("base64") });
    raw({ ...instruction, dataB64: Buffer.concat([bytes, Buffer.from([0])]).toString("base64") });
    for (let index = 0; index < instruction.keys.length; index++) {
      for (const privilege of ["isSigner", "isWritable"] as const) {
        const changed = structuredClone(instruction);
        changed.keys[index]![privilege] = !changed.keys[index]![privilege];
        raw(changed);
      }
      if (index < (name.startsWith("matcher_") ? 7 : instruction.keys.length)) {
        raw({ ...instruction, keys: instruction.keys.slice(0, index) });
      }
    }
  }
});

test("matcher modes, side tags, zero bounds, market and deployment identities fail closed", () => {
  const instruction = vectorNamed("matcher_open_short");
  const bytes = Buffer.from(instruction.dataB64, "base64");
  for (const [offset, value] of [[1, 0], [1, 2], [2, 2], [2, 4], [2, 255], [3, 2], [3, 255]]) {
    const changed = Buffer.from(bytes); changed[offset!] = value!;
    raw({ ...instruction, dataB64: changed.toString("base64") });
  }
  for (const offset of [4, 12]) {
    const changed = Buffer.from(bytes); changed.fill(0, offset, offset + 8);
    raw({ ...instruction, dataB64: changed.toString("base64") });
  }
  for (const index of [0, 3, 4, 5, 6]) {
    const changed = structuredClone(instruction);
    changed.keys[index]!.pubkey = instruction.keys[2]!.pubkey;
    raw(changed);
  }
  raw({ ...instruction, programId: instruction.keys[2]!.pubkey });
});

test("closure keeps the third-party writable rent recipient for the signer", () => {
  const instruction = vectorNamed("close_to_other_recipient");
  const before = structuredClone(instruction);
  assert.notEqual(instruction.keys[1]!.pubkey, instruction.keys[2]!.pubkey);
  assert.equal(instruction.keys[2]!.isWritable, true);
  assert.equal(decodeInstruction(instruction).actions[0]!.kind, "perp.account");
  assert.deepEqual(instruction, before);
});
