import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeInstructions } from "@opensquadron/decode";
import { tokenMetadata } from "./metadata.ts";
import { verifiedRpc } from "./verified.ts";
import { context, testSource, TOKEN_ACCOUNT, LIVE_VAULT } from "./testsupport/source.ts";
import { FIXTURE_USDC } from "../fixture/data.ts";

test("SPL proposal descriptions use verified mint decimals without rounding raw u64 amounts", async () => {
  const source = testSource();
  const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(9007199254740993n, 1);
  const instructions = [{ programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    keys: [TOKEN_ACCOUNT, LIVE_VAULT, LIVE_VAULT].map(pubkey => ({ pubkey, isSigner: false, isWritable: true })),
    dataB64: data.toString("base64") }];
  const metadata = await tokenMetadata(verifiedRpc(source.rpc, context().signal), instructions, 100);
  assert.equal(metadata.tokenAccounts!.get(TOKEN_ACCOUNT)!.decimals, 6);
  const result = decodeInstructions(instructions, metadata);
  assert.deepEqual(result.flags, []);
  const action = result.actions[0]!;
  assert.equal(action.kind, "transfer");
  if (action.kind === "transfer") {
    assert.equal(action.asset.mint, FIXTURE_USDC); assert.equal(action.amount, "9007199254.740993");
  }
  assert.ok(source.verifiedCalls.some(call => call.includes(FIXTURE_USDC)));
});
