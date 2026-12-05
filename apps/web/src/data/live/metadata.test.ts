import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import type { Ix } from "@opensquadron/contracts";
import { decodeInstructions, describe } from "@opensquadron/decode";
import { tokenMetadata } from "./metadata.ts";
import { decodeWithVenues } from "./venueDecode.ts";
import { verifiedRpc } from "./verified.ts";
import { context, testSource, TOKEN_ACCOUNT, LIVE_VAULT } from "./testsupport/source.ts";
import { FIXTURE_USDC } from "../fixture/data.ts";
import { VERIFIED_USDC_MINT, WRAPPED_SOL_MINT } from "./tokens.ts";

test("SPL proposal descriptions use verified mint decimals without rounding raw u64 amounts", async () => {
  const source = testSource();
  const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(9007199254740993n, 1);
  const instructions = [{ programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    keys: [TOKEN_ACCOUNT, LIVE_VAULT, LIVE_VAULT].map(pubkey => ({ pubkey, isSigner: false, isWritable: true })),
    dataB64: data.toString("base64") }];
  const metadata = await tokenMetadata(verifiedRpc(source.rpc, context().signal), instructions, 100);
  assert.equal(metadata.tokenAccounts!.get(TOKEN_ACCOUNT)!.decimals, 6);
  assert.equal(metadata.tokenAccounts!.get(TOKEN_ACCOUNT)!.symbol, "USDC");
  const result = decodeInstructions(instructions, metadata);
  assert.deepEqual(result.flags, []);
  const action = result.actions[0]!;
  assert.equal(action.kind, "transfer");
  if (action.kind === "transfer") {
    assert.equal(action.asset.mint, FIXTURE_USDC); assert.equal(action.amount, "9007199254.740993");
  }
  assert.ok(source.verifiedCalls.some(call => call.includes(FIXTURE_USDC)));
});

test("tokenMetadata reads verified source token account and dest mint for Jupiter v6 swaps (rehearsal proposal #3)", async () => {
  const receipt = JSON.parse(
    readFileSync(new URL("../../../../../packages/swap/live/receipts/swap-instructions.json", import.meta.url), "utf8"),
  ) as {
    setupInstructions: { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }[];
    swapInstruction: { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string };
    cleanupInstruction: { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string };
  };
  const toIx = (raw: { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }): Ix => ({
    programId: raw.programId,
    keys: raw.accounts,
    dataB64: raw.data,
  });
  const instructions: Ix[] = [
    ...receipt.setupInstructions.map(toIx),
    toIx(receipt.swapInstruction),
    toIx(receipt.cleanupInstruction),
  ];

  const source = testSource();
  const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const wsolMintData = Buffer.alloc(82); wsolMintData[44] = 9; wsolMintData[45] = 1;
  const vaultUsdcAta = "Dpe2QQEV44eQ8Z5j92Dxmz1Y4jR52Wsy6pi4uVo8HN3n";
  const vault = "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE";
  const usdcAtaData = Buffer.alloc(165);
  new PublicKey(VERIFIED_USDC_MINT).toBuffer().copy(usdcAtaData, 0);
  new PublicKey(vault).toBuffer().copy(usdcAtaData, 32);
  usdcAtaData.writeBigUInt64LE(23977226n, 64); usdcAtaData[108] = 1;
  source.store.set(WRAPPED_SOL_MINT, { address: WRAPPED_SOL_MINT, owner: tokenProgram, lamports: "1", executable: false, dataB64: wsolMintData.toString("base64"), slot: 100 });
  source.store.set(vaultUsdcAta, { address: vaultUsdcAta, owner: tokenProgram, lamports: "1", executable: false, dataB64: usdcAtaData.toString("base64"), slot: 100 });
  // Note: WSOL ATA (2vZP5dz...) is intentionally absent (closed by cleanupInstruction after execution).

  const metadata = await tokenMetadata(verifiedRpc(source.rpc, context().signal), instructions, 100);
  assert.equal(metadata.tokenAccounts?.get(vaultUsdcAta)?.symbol, "USDC");
  assert.equal(metadata.assets?.get(WRAPPED_SOL_MINT)?.symbol, "SOL");

  const swapResult = decodeWithVenues(instructions[1]!, [], metadata);
  assert.deepEqual(swapResult.flags, []);
  assert.equal(swapResult.actions[0]?.kind, "swap");
  assert.equal(describe(swapResult.actions[0]!).title, "Swap 1 USDC for SOL");
});
