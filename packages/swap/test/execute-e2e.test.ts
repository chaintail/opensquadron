/**
 * LiteSVM end-to-end tests for SOL -> USDC wrap / SyncNative / settlement / close-WSOL vault swaps.
 *
 * Honesty note on BPF programs executed:
 * `@opensquadron/testkit` ships Squads v4 (`SQDS4ep...`) plus LiteSVM's native System, SPL Token,
 * and SPL Associated Token Account programs, and does NOT ship a Jupiter v6 router or spot AMM
 * `.so` binary. Accordingly:
 *  - Test 1 verifies a full `buildSwapPlanFromQuote` Jupiter V2 SOL->USDC `InnerPlan` through real
 *    Squads v4 `vault_transaction_create` + `@opensquadron/txcheck` `verifyPrepared` + on-chain
 *    `VaultTransaction` readback + `verifyVaultSwap(..., { compiled: true })` + `proposal_approve`.
 *  - Tests 2 & 3 take the verbatim wrap (CreateATA WSOL, SystemProgram.transfer, SPL SyncNative,
 *    CreateATA USDC) and close-WSOL (SPL CloseAccount) instructions emitted by
 *    `buildSwapPlanFromQuote`, substitute real SPL Token `TransferChecked` legs in place of the
 *    absent Jupiter v6 router instruction, and execute the full sequence via real Squads v4
 *    `vault_transaction_execute` CPI on LiteSVM — verifying exact vault SOL/USDC balances,
 *    zero residual WSOL account, and `checkSimulatedOutput` drift refusal on real post-simulation
 *    account deltas.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { AccountInfo, Address, AssetRef, InnerPlan, Ix, PreparedTx, Rpc, SignAction, SignIntent } from "@opensquadron/contracts";
import { PreparedTxSchema } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { decodeTransactionAccount, verifyPrepared } from "@opensquadron/txcheck";
import { advance, ATA, makeSvm, requireSuccess, sendV0, setupMultisig, SQUADS, TOKEN, tokenAmount, USDC } from "@opensquadron/testkit";
import type { Svm } from "@opensquadron/testkit";
import {
  assertSimulatedOutput,
  buildSwapPlanFromQuote,
  checkSimulatedOutput,
  isSwapRefusalError,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  parseJupiterBuild,
  parseSwapGate,
  USDC_MINT,
  verifyVaultSwap,
  WSOL_MINT,
} from "../src/index.ts";
import rawReverse from "./v2/direct-1dex-reverse.json" with { type: "json" };

const policy = parseSwapGate(JSON.parse(readFileSync(new URL("../../../proof/gates/s1.json", import.meta.url), "utf8")));
const ORIGINAL_TAKER = "E7hDQc6VJAJX4fWF5o4PVHttDYZPbNU4XCqTwzMYCxuf";
const USDC_ASSET: AssetRef = { mint: USDC_MINT, symbol: "USDC", decimals: 6 };
const SOL_ASSET: AssetRef = { mint: "SOL", symbol: "SOL", decimals: 9 };
const WSOL_ASSET: AssetRef = { mint: WSOL_MINT, symbol: "SOL", decimals: 9 };

function localRpc(svm: Svm): Rpc {
  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a
      ? {
          address,
          owner: a.owner.toBase58(),
          lamports: a.lamports.toString(),
          executable: a.executable,
          dataB64: a.data.toString("base64"),
          slot: Number(svm.getClock().slot),
        }
      : null;
  };
  const unavailable = async (): Promise<never> => {
    throw new Error("No unverified reads or network submission allowed");
  };
  return {
    endpoint: "local:first",
    getAccount: unavailable,
    getAccounts: unavailable,
    getProgramAccounts: unavailable,
    send: unavailable,
    getSignatureStatuses: unavailable,
    readVerified: async (addresses) => {
      const first = addresses.map(account);
      return {
        accounts: first,
        read: {
          match: true,
          endpoints: ["local:first", "local:second"],
          accounts: first.flatMap((a) =>
            a
              ? [{
                  address: a.address,
                  slot: a.slot,
                  dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex"),
                }]
              : [],
          ),
        },
      };
    },
    getLatestBlockhash: async () => ({
      blockhash: svm.latestBlockhash(),
      lastValidBlockHeight: 999_999_999,
      slot: Number(svm.getClock().slot),
    }),
    simulate: async (txB64) => {
      svm.inner.setSigverify(false);
      try {
        const res = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, "base64"));
        const meta = res.meta();
        return {
          err: "err" in res ? res.toString() : null,
          logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          slot: Number(svm.getClock().slot),
        };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
  };
}

function submit(svm: Svm, tx: PreparedTx, signers: Keypair[]) {
  const wire = VersionedTransaction.deserialize(Buffer.from(tx.txB64, "base64"));
  wire.message.recentBlockhash = svm.latestBlockhash();
  wire.sign(signers);
  const res = svm.sendTransaction(wire);
  if ("err" in res) {
    assert.fail(`${tx.squadsInstructions.join(",")}: ${res.toString()}\n${res.meta().logs().join("\n")}`);
  }
  advance(svm);
  return res;
}

function vaultMessageBytes(vault: PublicKey, plan: InnerPlan): Uint8Array {
  const instructions = plan.instructions.map(
    (ix) =>
      new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
        data: Buffer.from(ix.dataB64, "base64"),
      }),
  );
  const message = new TransactionMessage({ payerKey: vault, recentBlockhash: PublicKey.default.toBase58(), instructions });
  return Uint8Array.from(
    squads.utils.transactionMessageToMultisigTransactionMessageBytes({
      message,
      addressLookupTableAccounts: [],
      vaultPda: vault,
    }),
  );
}

function shown(action: SignAction, multisig: string, index: string, payload: Uint8Array): SignIntent {
  return {
    action,
    multisig,
    vaultIndex: 0,
    transactionIndex: index,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
  };
}

function splTransferCheckedIx(params: {
  source: PublicKey;
  mint: PublicKey;
  destination: PublicKey;
  authority: PublicKey;
  amount: bigint;
  decimals: number;
}): Ix {
  const data = Buffer.alloc(10);
  data[0] = 12; // SPL Token TransferChecked
  data.writeBigUInt64LE(params.amount, 1);
  data[9] = params.decimals;
  return {
    programId: TOKEN.toBase58(),
    keys: [
      { pubkey: params.source.toBase58(), isSigner: false, isWritable: true },
      { pubkey: params.mint.toBase58(), isSigner: false, isWritable: false },
      { pubkey: params.destination.toBase58(), isSigner: false, isWritable: true },
      { pubkey: params.authority.toBase58(), isSigner: true, isWritable: false },
    ],
    dataB64: data.toString("base64"),
  };
}

function splApproveIx(params: {
  source: PublicKey;
  delegate: PublicKey;
  owner: PublicKey;
  amount: bigint;
}): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 4; // SPL Token Approve
  data.writeBigUInt64LE(params.amount, 1);
  return new TransactionInstruction({
    programId: TOKEN,
    keys: [
      { pubkey: params.source, isSigner: false, isWritable: true },
      { pubkey: params.delegate, isSigner: false, isWritable: false },
      { pubkey: params.owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

function seedNativeWsolMint(svm: Svm) {
  const data = Buffer.alloc(82);
  data[44] = 9; // decimals = 9
  data[45] = 1; // is_initialized = true
  svm.setAccount(new PublicKey(WSOL_MINT), {
    lamports: svm.minimumBalanceForRentExemption(82),
    data,
    owner: TOKEN,
    executable: false,
  });
}

function createAtaIdempotent(svm: Svm, payer: Keypair, owner: PublicKey, mint: PublicKey): PublicKey {
  const ata = new PublicKey(associatedTokenAddress(owner.toBase58(), mint.toBase58(), TOKEN_PROGRAM));
  const ix = new TransactionInstruction({
    programId: ATA,
    data: Buffer.from([1]),
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN, isSigner: false, isWritable: false },
    ],
  });
  requireSuccess(sendV0(svm, payer, [payer], [ix], "create_ata"));
  advance(svm);
  return ata;
}

function remapReverseBuild(vault: Address) {
  const oldUsdc = associatedTokenAddress(ORIGINAL_TAKER, USDC_MINT, TOKEN_PROGRAM);
  const oldWsol = associatedTokenAddress(ORIGINAL_TAKER, WSOL_MINT, TOKEN_PROGRAM);
  const newUsdc = associatedTokenAddress(vault, USDC_MINT, TOKEN_PROGRAM);
  const newWsol = associatedTokenAddress(vault, WSOL_MINT, TOKEN_PROGRAM);
  const remapKey = (pk: string): string =>
    pk === ORIGINAL_TAKER ? vault : pk === oldUsdc ? newUsdc : pk === oldWsol ? newWsol : pk;
  const remapIx = <T extends { accounts: { pubkey: string }[] }>(ix: T): T => ({
    ...ix,
    accounts: ix.accounts.map((a) => ({ ...a, pubkey: remapKey(a.pubkey) })),
  });
  const adapted = {
    ...structuredClone(rawReverse),
    setupInstructions: rawReverse.setupInstructions.map(remapIx),
    swapInstruction: remapIx(rawReverse.swapInstruction),
    cleanupInstruction: remapIx(rawReverse.cleanupInstruction),
    addressesByLookupTableAddress: {},
  };
  const parsed = parseJupiterBuild(adapted, {
    inputMint: WSOL_MINT,
    outputMint: USDC_MINT,
    taker: vault,
    wrapAndUnwrapSol: true,
    amount: rawReverse.inAmount,
    slippageBps: rawReverse.slippageBps,
  });
  return { parsed, newUsdc, newWsol };
}

/** Extract post-simulation SPL token balance (0n if account is absent) from LiteSVM simulateVersionedTransaction. */
function simulateExecuteUsdcBalance(svm: Svm, execTx: PreparedTx, vaultUsdcAta: PublicKey): bigint {
  const wire = VersionedTransaction.deserialize(Buffer.from(execTx.txB64, "base64"));
  wire.message.recentBlockhash = svm.latestBlockhash();
  svm.inner.setSigverify(false);
  try {
    const sim = svm.inner.simulateVersionedTransaction(wire.serialize());
    if ("err" in sim) {
      assert.fail(`execute simulation failed: ${sim.toString()}\n${sim.meta().logs().join("\n")}`);
    }
    const targetBytes = vaultUsdcAta.toBytes();
    const post = sim.postAccounts().find((entry) => Buffer.from(entry.address).equals(targetBytes));
    if (!post) return 0n;
    const data = Buffer.from(post.account().data());
    assert.equal(data.length, 165);
    return data.readBigUInt64LE(64);
  } finally {
    svm.inner.setSigverify(true);
  }
}

test("LiteSVM Squads v4 stores, verifies via txcheck + verifyVaultSwap, and approves a SOL->USDC wrap-swap-close InnerPlan", async () => {
  const svm = makeSvm({ snapshot: "jupiter", programs: [SQUADS.program] });
  const squad = setupMultisig(svm, { timeLock: 0 });
  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const creator = squad.member.publicKey.toBase58();
  const builders = createSquadsWriteBuilders(localRpc(svm));

  const { parsed, newUsdc, newWsol } = remapReverseBuild(vault);
  const built = buildSwapPlanFromQuote({
    ...parsed,
    policy,
    request: {
      env: {
        multisig,
        vault,
        vaultIndex: 0,
        transactionIndex: "1",
        transactionPda: squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n })[0].toBase58(),
        ephemeralSigners: [],
        timeLockSec: 0,
      },
      sell: SOL_ASSET,
      buy: USDC_ASSET,
      sellAmount: rawReverse.inAmount,
      maxSlippageBps: 50,
    },
  });
  assert.equal(built.plan.instructions.length, 6);
  assert.equal(built.plan.instructions[4]!.programId, JUPITER_AGGREGATOR_PROGRAM_ID);

  const [createTx] = await builders.createProposal({
    multisig,
    creator,
    alsoApprove: false,
    plan: built.plan,
  });
  assert.ok(createTx);
  PreparedTxSchema.parse(createTx);
  const payload = vaultMessageBytes(squad.vaultPda, built.plan);
  const checkCreate = verifyPrepared(createTx, creator, shown("vault.create", multisig, "1", payload), { vaultMessage: payload });
  assert.equal(checkCreate.ok, true, checkCreate.ok ? "" : checkCreate.refusal.code);
  submit(svm, createTx, [squad.member]);

  // Read back the raw on-chain VaultTransaction stored by Squads v4 and verify the compiled route.
  const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n });
  const rawTxAccount = Uint8Array.from(svm.getAccount(txPda)!.data);
  const stored = decodeTransactionAccount(rawTxAccount);
  assert.equal(stored.kind, "vault");
  assert.equal(stored.message.instructions.length, 6);

  const { accountKeys, numSigners, numWritableSigners, numWritableNonSigners } = stored.message;
  const storedIxs: Ix[] = stored.message.instructions.map((ix) => ({
    programId: accountKeys[ix.programIdIndex]!,
    keys: ix.accountIndexes.map((idx) => ({
      pubkey: accountKeys[idx]!,
      isSigner: idx < numSigners,
      isWritable: idx < numSigners ? idx < numWritableSigners : idx < numSigners + numWritableNonSigners,
    })),
    dataB64: Buffer.from(ix.data).toString("base64"),
  }));

  const verified = verifyVaultSwap({
    instructions: storedIxs,
    vault,
    compiled: true,
    policy,
    context: {
      assets: new Map([
        [USDC_MINT, USDC_ASSET],
        [WSOL_MINT, WSOL_ASSET],
      ]),
      tokenAccounts: new Map([
        [newWsol, WSOL_ASSET],
        [newUsdc, USDC_ASSET],
      ]),
    },
  });
  assert.equal(verified.sellNative, true);
  assert.equal(verified.buyNative, false);
  assert.deepEqual(verified.labels, ["1DEX"]);
  assert.equal(verified.swap.inAmountRaw, rawReverse.inAmount);
  assert.equal(verified.swap.minBuyAmountRaw, built.frozenMinOutRaw);

  // Approve through Squads v4 write builder + txcheck.
  const voteTx = await builders.vote({ multisig, index: "1", member: creator, vote: "approve" });
  const checkVote = verifyPrepared(voteTx, creator, shown("approve", multisig, "1", payload), { transactionAccount: rawTxAccount });
  assert.equal(checkVote.ok, true, checkVote.ok ? "" : checkVote.refusal.code);
  submit(svm, voteTx, [squad.member]);
  const [proposalPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: 1n });
  assert.equal(squads.accounts.Proposal.deserialize(svm.getAccount(proposalPda)!.data)[0].status.__kind, "Approved");
});

test("LiteSVM Squads v4 execute() CPI runs verbatim wrap -> SyncNative -> SPL TransferChecked legs -> close-WSOL with exact balances and zero residual WSOL", async () => {
  const svm = makeSvm({ snapshot: "jupiter", programs: [SQUADS.program] });
  seedNativeWsolMint(svm);
  const squad = setupMultisig(svm, { timeLock: 0 });
  const vaultStart = 1_000_000_000n;
  svm.airdrop(squad.vaultPda, vaultStart);

  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const creator = squad.member.publicKey.toBase58();
  const builders = createSquadsWriteBuilders(localRpc(svm));

  // Extract verbatim setup ([0..3]) and close-WSOL ([5]) instructions from buildSwapPlanFromQuote.
  const { parsed, newUsdc, newWsol } = remapReverseBuild(vault);
  const built = buildSwapPlanFromQuote({
    ...parsed,
    policy,
    request: {
      env: {
        multisig,
        vault,
        vaultIndex: 0,
        transactionIndex: "1",
        transactionPda: squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n })[0].toBase58(),
        ephemeralSigners: [],
        timeLockSec: 0,
      },
      sell: SOL_ASSET,
      buy: USDC_ASSET,
      sellAmount: rawReverse.inAmount,
      maxSlippageBps: 50,
    },
  });
  const wrapInstructions = built.plan.instructions.slice(0, 4);
  const closeWsolInstruction = built.plan.instructions[5]!;

  // Set up an SPL counterparty pool holding USDC (delegated to vaultPda for the atomic TransferChecked leg)
  // and a WSOL ATA receiving the vault's wrapped SOL.
  const counterparty = Keypair.generate();
  svm.airdrop(counterparty.publicKey, 100_000_000n);
  const counterpartyUsdcAta = createAtaIdempotent(svm, counterparty, counterparty.publicKey, USDC);
  const counterpartyWsolAta = createAtaIdempotent(svm, counterparty, counterparty.publicKey, new PublicKey(WSOL_MINT));
  const poolUsdcAccount = svm.getAccount(counterpartyUsdcAta)!;
  poolUsdcAccount.data.writeBigUInt64LE(10_000_000n, 64);
  svm.setAccount(counterpartyUsdcAta, poolUsdcAccount);
  advance(svm);

  const sellLamports = BigInt(rawReverse.inAmount);
  const quotedUsdc = BigInt(built.quotedOutRaw);
  requireSuccess(sendV0(svm, counterparty, [counterparty], [splApproveIx({
    source: counterpartyUsdcAta,
    delegate: squad.vaultPda,
    owner: counterparty.publicKey,
    amount: quotedUsdc,
  })], "counterparty_approve_usdc"));
  advance(svm);

  const vaultWsolPk = new PublicKey(newWsol);
  const vaultUsdcPk = new PublicKey(newUsdc);
  assert.equal(svm.getAccount(vaultWsolPk), null);
  assert.equal(svm.getAccount(vaultUsdcPk), null);

  const executablePlan: InnerPlan = {
    vaultIndex: 0,
    ephemeralSigners: 0,
    lookupTables: [],
    actions: built.plan.actions,
    instructions: [
      ...wrapInstructions,
      splTransferCheckedIx({
        source: vaultWsolPk,
        mint: new PublicKey(WSOL_MINT),
        destination: counterpartyWsolAta,
        authority: squad.vaultPda,
        amount: sellLamports,
        decimals: 9,
      }),
      splTransferCheckedIx({
        source: counterpartyUsdcAta,
        mint: USDC,
        destination: vaultUsdcPk,
        authority: squad.vaultPda,
        amount: quotedUsdc,
        decimals: 6,
      }),
      closeWsolInstruction,
    ],
  };

  // Create and approve through Squads v4 + txcheck verification.
  const [createTx] = await builders.createProposal({ multisig, creator, alsoApprove: true, plan: executablePlan });
  assert.ok(createTx);
  const payload = vaultMessageBytes(squad.vaultPda, executablePlan);
  const checkCreate = verifyPrepared(createTx, creator, shown("vault.createAndApprove", multisig, "1", payload), { vaultMessage: payload });
  assert.equal(checkCreate.ok, true, checkCreate.ok ? "" : checkCreate.refusal.code);
  submit(svm, createTx, [squad.member]);

  // Build execute tx, verify with txcheck, simulate on LiteSVM, and checkSimulatedOutput before broadcast.
  const [txPda] = squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n });
  const rawTxAccount = Uint8Array.from(svm.getAccount(txPda)!.data);
  const execTx = await builders.execute({ multisig, index: "1", member: creator });
  PreparedTxSchema.parse(execTx);
  const checkExec = verifyPrepared(execTx, creator, shown("execute", multisig, "1", payload), { transactionAccount: rawTxAccount });
  assert.equal(checkExec.ok, true, checkExec.ok ? "" : checkExec.refusal.code);

  const simulatedUsdcOut = simulateExecuteUsdcBalance(svm, execTx, vaultUsdcPk);
  assert.equal(simulatedUsdcOut, quotedUsdc);
  const simCheck = assertSimulatedOutput({
    quotedOutRaw: built.quotedOutRaw,
    frozenMinOutRaw: built.frozenMinOutRaw,
    simulatedOutRaw: simulatedUsdcOut,
  });
  assert.equal(simCheck.ok, true);
  assert.equal(simCheck.belowQuoteBps, 0);

  // Execute through real Squads v4 CPI on LiteSVM.
  submit(svm, execTx, [squad.member]);

  const [proposalPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: 1n });
  assert.equal(squads.accounts.Proposal.deserialize(svm.getAccount(proposalPda)!.data)[0].status.__kind, "Executed");
  assert.equal(tokenAmount(svm, vaultUsdcPk), quotedUsdc);
  assert.equal(tokenAmount(svm, counterpartyWsolAta), sellLamports);
  assert.equal(tokenAmount(svm, counterpartyUsdcAta), 10_000_000n - quotedUsdc);
  // Zero residual WSOL account: CloseAccount returned the WSOL ATA rent to the vault.
  assert.equal(svm.getAccount(vaultWsolPk), null);
  const usdcAtaRent = svm.getAccount(vaultUsdcPk)!.lamports;
  assert.equal(svm.getAccount(squad.vaultPda)!.lamports, vaultStart - sellLamports - usdcAtaRent);
});

test("LiteSVM execute simulation feeds real postAccounts delta into checkSimulatedOutput and refuses drift without broadcasting", async () => {
  const svm = makeSvm({ snapshot: "jupiter", programs: [SQUADS.program] });
  seedNativeWsolMint(svm);
  const squad = setupMultisig(svm, { timeLock: 0 });
  const vaultStart = 1_000_000_000n;
  svm.airdrop(squad.vaultPda, vaultStart);

  const multisig = squad.multisigPda.toBase58();
  const vault = squad.vaultPda.toBase58();
  const creator = squad.member.publicKey.toBase58();
  const builders = createSquadsWriteBuilders(localRpc(svm));

  const { parsed, newUsdc, newWsol } = remapReverseBuild(vault);
  const built = buildSwapPlanFromQuote({
    ...parsed,
    policy,
    request: {
      env: {
        multisig,
        vault,
        vaultIndex: 0,
        transactionIndex: "1",
        transactionPda: squads.getTransactionPda({ multisigPda: squad.multisigPda, index: 1n })[0].toBase58(),
        ephemeralSigners: [],
        timeLockSec: 0,
      },
      sell: SOL_ASSET,
      buy: USDC_ASSET,
      sellAmount: rawReverse.inAmount,
      maxSlippageBps: 50,
    },
  });

  const counterparty = Keypair.generate();
  svm.airdrop(counterparty.publicKey, 100_000_000n);
  const counterpartyUsdcAta = createAtaIdempotent(svm, counterparty, counterparty.publicKey, USDC);
  const counterpartyWsolAta = createAtaIdempotent(svm, counterparty, counterparty.publicKey, new PublicKey(WSOL_MINT));
  const poolUsdcAccount = svm.getAccount(counterpartyUsdcAta)!;
  poolUsdcAccount.data.writeBigUInt64LE(10_000_000n, 64);
  svm.setAccount(counterpartyUsdcAta, poolUsdcAccount);
  advance(svm);

  // Case 1: Simulated output (569_000) beats a wider 200 bps frozen min (564_361) but breaches the 1% below-quote cap.
  // Case 2: Simulated output (572_998) falls 1 raw atom below the 50 bps frozen min (572_999).
  const cases = [
    { label: "exceeds-1pct-below-quote", delivered: 569_000n, frozenMin: "564361", expectMeetsFrozen: true, index: "1" },
    { label: "below-frozen-minimum", delivered: 572_998n, frozenMin: built.frozenMinOutRaw, expectMeetsFrozen: false, index: "2" },
  ] as const;

  for (const c of cases) {
    requireSuccess(sendV0(svm, counterparty, [counterparty], [splApproveIx({
      source: counterpartyUsdcAta,
      delegate: squad.vaultPda,
      owner: counterparty.publicKey,
      amount: c.delivered,
    })], `approve_${c.label}`));
    advance(svm);

    const driftedPlan: InnerPlan = {
      vaultIndex: 0,
      ephemeralSigners: 0,
      lookupTables: [],
      actions: built.plan.actions,
      instructions: [
        ...built.plan.instructions.slice(0, 4),
        splTransferCheckedIx({
          source: new PublicKey(newWsol),
          mint: new PublicKey(WSOL_MINT),
          destination: counterpartyWsolAta,
          authority: squad.vaultPda,
          amount: BigInt(rawReverse.inAmount),
          decimals: 9,
        }),
        splTransferCheckedIx({
          source: counterpartyUsdcAta,
          mint: USDC,
          destination: new PublicKey(newUsdc),
          authority: squad.vaultPda,
          amount: c.delivered,
          decimals: 6,
        }),
        built.plan.instructions[5]!,
      ],
    };

    const [createTx] = await builders.createProposal({ multisig, creator, alsoApprove: true, plan: driftedPlan });
    assert.ok(createTx);
    assert.equal(createTx.transactionIndex, c.index);
    submit(svm, createTx, [squad.member]);

    const execTx = await builders.execute({ multisig, index: c.index, member: creator });
    const simulatedOut = simulateExecuteUsdcBalance(svm, execTx, new PublicKey(newUsdc));
    assert.equal(simulatedOut, c.delivered, c.label);

    const check = checkSimulatedOutput({
      quotedOutRaw: built.quotedOutRaw,
      frozenMinOutRaw: c.frozenMin,
      simulatedOutRaw: simulatedOut,
    });
    assert.equal(check.ok, false, c.label);
    assert.equal(check.meetsFrozenMinimum, c.expectMeetsFrozen, c.label);
    assert.equal(check.refusal?.code, "SIMULATION_OUTPUT_TOO_LOW", c.label);
    assert.throws(
      () =>
        assertSimulatedOutput({
          quotedOutRaw: built.quotedOutRaw,
          frozenMinOutRaw: c.frozenMin,
          simulatedOutRaw: simulatedOut,
        }),
      (err: unknown) => isSwapRefusalError(err) && err.code === "SIMULATION_OUTPUT_TOO_LOW",
    );

    // Refusal prevented broadcast: proposal stays Approved and vault balances stay untouched.
    const [proposalPda] = squads.getProposalPda({ multisigPda: squad.multisigPda, transactionIndex: BigInt(c.index) });
    assert.equal(squads.accounts.Proposal.deserialize(svm.getAccount(proposalPda)!.data)[0].status.__kind, "Approved");
    assert.equal(svm.getAccount(squad.vaultPda)!.lamports, vaultStart);
    assert.equal(svm.getAccount(new PublicKey(newUsdc)), null);
    assert.equal(svm.getAccount(new PublicKey(newWsol)), null);
  }
});
