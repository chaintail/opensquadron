import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Keypair, SystemProgram } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  isSwapRefusalError,
  JITO_TIP_ACCOUNTS,
  prepareSwapInstructions,
  SYSTEM_PROGRAM_ID,
  TIP_PROGRAMS,
  USDC_MINT,
  WSOL_MINT,
} from "../src/index.ts";
import type { JupiterApiInstruction, JupiterSwapInstructionsResponse } from "../src/index.ts";

function readRepoJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(new URL(`../../../${relativePath}`, import.meta.url), "utf8")) as T;
}

const directSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-direct.json");
const routedSwapIx = readRepoJson<JupiterSwapInstructionsResponse>("tools/gates/s1/receipts/swap-ix-routed.json");
const R1_VAULT: Address = "72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J";

function systemTransferIx(from: Address, to: Address, lamports: bigint): JupiterApiInstruction {
  const buf = Buffer.alloc(12);
  buf.writeUInt32LE(2, 0);
  buf.writeBigUInt64LE(lamports, 4);
  return {
    programId: SYSTEM_PROGRAM_ID,
    accounts: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data: buf.toString("base64"),
  };
}

test("prepareSwapInstructions strips compute-budget and tip instructions and carries lookup tables", () => {
  const jitoTipDest = [...JITO_TIP_ACCOUNTS][0]!;
  const tipProgram = [...TIP_PROGRAMS][0]!;
  const augmented: JupiterSwapInstructionsResponse = {
    ...routedSwapIx,
    setupInstructions: [
      ...(routedSwapIx.setupInstructions ?? []),
      systemTransferIx(R1_VAULT, jitoTipDest, 10_000n),
    ],
    otherInstructions: [
      {
        programId: tipProgram,
        accounts: [{ pubkey: R1_VAULT, isSigner: false, isWritable: false }],
        data: Buffer.from([1, 2, 3]).toString("base64"),
      },
    ],
    addressLookupTableAddresses: [
      ...(routedSwapIx.addressLookupTableAddresses ?? []),
      routedSwapIx.addressLookupTableAddresses![0]!, // duplicate should be deduplicated
    ],
  };

  const prepared = prepareSwapInstructions({
    swapResponse: augmented,
    vault: R1_VAULT,
    sellSplMint: USDC_MINT,
    buySplMint: WSOL_MINT,
    sellAmountRaw: 2_000_000n,
    sellIsNativeSol: false,
    buyIsNativeSol: true,
  });

  assert.equal(prepared.stripped.computeBudgetCount, 1);
  assert.equal(prepared.stripped.tipCount, 2);
  assert.equal(prepared.instructions.some((ix) => ix.programId === COMPUTE_BUDGET_PROGRAM_ID), false);
  assert.equal(prepared.instructions.some((ix) => ix.programId === tipProgram), false);
  assert.equal(prepared.instructions.length, 3); // setup ATA + swap + cleanup CloseAccount
  assert.equal(prepared.unwrapsSol, true);
  assert.equal(prepared.lookupTables.length, 2);
  assert.equal(prepared.distinctAccounts, 39);
});

test("prepareSwapInstructions refuses unexpected otherInstructions, tokenLedger, and non-vault signers", () => {
  const attacker = Keypair.generate().publicKey.toBase58();

  // Unexpected other instruction
  assert.throws(
    () =>
      prepareSwapInstructions({
        swapResponse: {
          ...directSwapIx,
          otherInstructions: [
            {
              programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
              accounts: [],
              data: Buffer.from("unexpected").toString("base64"),
            },
          ],
        },
        vault: R1_VAULT,
        sellSplMint: USDC_MINT,
        buySplMint: WSOL_MINT,
        sellAmountRaw: 2_000_000n,
        sellIsNativeSol: false,
        buyIsNativeSol: true,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "UNSAFE_INSTRUCTIONS",
  );

  // Token-ledger instruction refused
  assert.throws(
    () =>
      prepareSwapInstructions({
        swapResponse: {
          ...directSwapIx,
          tokenLedgerInstruction: {
            programId: directSwapIx.swapInstruction!.programId,
            accounts: [],
            data: Buffer.from([1]).toString("base64"),
          },
        },
        vault: R1_VAULT,
        sellSplMint: USDC_MINT,
        buySplMint: WSOL_MINT,
        sellAmountRaw: 2_000_000n,
        sellIsNativeSol: false,
        buyIsNativeSol: true,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "UNSAFE_INSTRUCTIONS",
  );

  // Unexpected signer in swap instruction
  assert.throws(
    () =>
      prepareSwapInstructions({
        swapResponse: {
          ...directSwapIx,
          swapInstruction: {
            ...directSwapIx.swapInstruction!,
            accounts: [
              ...directSwapIx.swapInstruction!.accounts,
              { pubkey: attacker, isSigner: true, isWritable: false },
            ],
          },
        },
        vault: R1_VAULT,
        sellSplMint: USDC_MINT,
        buySplMint: WSOL_MINT,
        sellAmountRaw: 2_000_000n,
        sellIsNativeSol: false,
        buyIsNativeSol: true,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "UNSAFE_INSTRUCTIONS",
  );

  // Cleanup closing WSOL to attacker instead of vault
  assert.throws(
    () =>
      prepareSwapInstructions({
        swapResponse: {
          ...directSwapIx,
          cleanupInstruction: {
            ...directSwapIx.cleanupInstruction!,
            accounts: directSwapIx.cleanupInstruction!.accounts.map((a, i) =>
              i === 1 ? { ...a, pubkey: attacker } : a,
            ),
          },
        },
        vault: R1_VAULT,
        sellSplMint: USDC_MINT,
        buySplMint: WSOL_MINT,
        sellAmountRaw: 2_000_000n,
        sellIsNativeSol: false,
        buyIsNativeSol: true,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "UNSAFE_INSTRUCTIONS",
  );
});

test("prepareSwapInstructions validates native SOL wrap transfer amount and SyncNative", () => {
  const vaultWsol = associatedTokenAddress(R1_VAULT, WSOL_MINT, TOKEN_PROGRAM);
  const ataCreate: JupiterApiInstruction = {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    accounts: [
      { pubkey: R1_VAULT, isSigner: true, isWritable: true },
      { pubkey: vaultWsol, isSigner: false, isWritable: true },
      { pubkey: R1_VAULT, isSigner: false, isWritable: false },
      { pubkey: WSOL_MINT, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId.toBase58(), isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]).toString("base64"),
  };
  const syncNative: JupiterApiInstruction = {
    programId: TOKEN_PROGRAM,
    accounts: [{ pubkey: vaultWsol, isSigner: false, isWritable: true }],
    data: Buffer.from([17]).toString("base64"),
  };

  // Correct wrap transfer amount passes
  const ok = prepareSwapInstructions({
    swapResponse: {
      computeBudgetInstructions: [],
      setupInstructions: [ataCreate, systemTransferIx(R1_VAULT, vaultWsol, 50_000_000n), syncNative],
      swapInstruction: directSwapIx.swapInstruction,
      cleanupInstruction: directSwapIx.cleanupInstruction,
      otherInstructions: [],
      addressLookupTableAddresses: [],
    },
    vault: R1_VAULT,
    sellSplMint: WSOL_MINT,
    buySplMint: USDC_MINT,
    sellAmountRaw: 50_000_000n,
    sellIsNativeSol: true,
    buyIsNativeSol: false,
  });
  assert.equal(ok.wrapsSol, true);

  // Wrong wrap transfer amount refused
  assert.throws(
    () =>
      prepareSwapInstructions({
        swapResponse: {
          computeBudgetInstructions: [],
          setupInstructions: [ataCreate, systemTransferIx(R1_VAULT, vaultWsol, 50_000_001n), syncNative],
          swapInstruction: directSwapIx.swapInstruction,
          cleanupInstruction: directSwapIx.cleanupInstruction,
          otherInstructions: [],
          addressLookupTableAddresses: [],
        },
        vault: R1_VAULT,
        sellSplMint: WSOL_MINT,
        buySplMint: USDC_MINT,
        sellAmountRaw: 50_000_000n,
        sellIsNativeSol: true,
        buyIsNativeSol: false,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "UNSAFE_INSTRUCTIONS",
  );
});

test("prepareSwapInstructions refuses routes exceeding the 64-account execute limit with MESSAGE_TOO_LARGE", () => {
  const extraAccounts = Array.from({ length: 50 }, () => ({
    pubkey: Keypair.generate().publicKey.toBase58(),
    isSigner: false,
    isWritable: false,
  }));
  assert.throws(
    () =>
      prepareSwapInstructions({
        swapResponse: {
          ...directSwapIx,
          swapInstruction: {
            ...directSwapIx.swapInstruction!,
            accounts: [...directSwapIx.swapInstruction!.accounts, ...extraAccounts],
          },
        },
        vault: R1_VAULT,
        sellSplMint: USDC_MINT,
        buySplMint: WSOL_MINT,
        sellAmountRaw: 2_000_000n,
        sellIsNativeSol: false,
        buyIsNativeSol: true,
      }),
    (err: unknown) => isSwapRefusalError(err) && err.code === "MESSAGE_TOO_LARGE",
  );
});
