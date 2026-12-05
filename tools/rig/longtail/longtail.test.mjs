import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey } from '@solana/web3.js';
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { makeSvm, sendV0, requireSuccess, advance } from '@opensquadron/testkit';
import {
  JUPITER_AGGREGATOR_PROGRAM_ID,
  JUPITER_EVENT_AUTHORITY,
  jupiterProgramAuthority,
  minimumOutRaw,
} from '@opensquadron/swap';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import {
  CAPS,
  ENDPOINTS,
  MAX_PRIORITY_FEE_LAMPORTS,
  REHEARSAL_VAULT,
  RIG_ADDRESS,
  SLIPPAGE_BPS,
  SWAP_USDC_RAW,
  TOKEN_PROGRAM,
  USDC_MINT,
  associatedTokenAddress,
  buildPlainWalletSwap,
  buildSkippedProof,
  buildVaultTransferInstructions,
  compileBoundedV0Tx,
  decodeMintAccount,
  decodeTokenAccount,
  evaluatePriceImpact,
  exact,
  priorityFeeLamports,
  readBoth,
  rpc,
  selectLongtailTarget,
  verifyLongtailMintForPurchase,
  withinCap,
} from './core.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, '../../..');

function makeMintAccountBytes({
  mintAuthority = null,
  supply = 1_000_000_000_000n,
  decimals = 9,
  isInitialized = true,
  freezeAuthority = null,
}) {
  const buf = Buffer.alloc(MINT_SIZE);
  if (mintAuthority) {
    buf.writeUInt32LE(1, 0);
    new PublicKey(mintAuthority).toBuffer().copy(buf, 4);
  }
  buf.writeBigUInt64LE(supply, 36);
  buf[44] = decimals;
  buf[45] = isInitialized ? 1 : 0;
  if (freezeAuthority) {
    buf.writeUInt32LE(1, 46);
    new PublicKey(freezeAuthority).toBuffer().copy(buf, 50);
  }
  return buf;
}

function makeSharedAccountsRouteIx({
  user,
  sourceMint,
  destMint,
  inAmount,
  quotedOutAmount,
  slippageBps,
  authorityId = 1,
}) {
  const programAuth = jupiterProgramAuthority(authorityId);
  const sourceAta = associatedTokenAddress(user, sourceMint, TOKEN_PROGRAM);
  const destAta = associatedTokenAddress(user, destMint, TOKEN_PROGRAM);
  const progSrcAta = associatedTokenAddress(programAuth, sourceMint, TOKEN_PROGRAM);
  const progDstAta = associatedTokenAddress(programAuth, destMint, TOKEN_PROGRAM);

  // shared_accounts_route discriminator + authorityId + 1-step routePlan (Whirlpool tag 17 + bool 0, 100%, 0->1)
  // + inAmount(u64) + quotedOutAmount(u64) + slippageBps(u16) + platformFeeBps(u8)
  const disc = Buffer.from([0xc1, 0x20, 0x9b, 0x33, 0x41, 0xd6, 0x9c, 0x81]);
  const body = Buffer.alloc(1 + 4 + 5 + 8 + 8 + 2 + 1);
  let o = 0;
  body[o++] = authorityId;
  body.writeUInt32LE(1, o);
  o += 4;
  body[o++] = 17; // Whirlpool
  body[o++] = 0; // aToB = false
  body[o++] = 100; // percent
  body[o++] = 0; // inputIndex
  body[o++] = 1; // outputIndex
  body.writeBigUInt64LE(inAmount, o);
  o += 8;
  body.writeBigUInt64LE(quotedOutAmount, o);
  o += 8;
  body.writeUInt16LE(slippageBps, o);
  o += 2;
  body[o++] = 0; // platformFeeBps

  const data = Buffer.concat([disc, body]).toString('base64');
  return {
    programId: JUPITER_AGGREGATOR_PROGRAM_ID,
    accounts: [
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: programAuth, isSigner: false, isWritable: false },
      { pubkey: user, isSigner: true, isWritable: false },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: progSrcAta, isSigner: false, isWritable: true },
      { pubkey: progDstAta, isSigner: false, isWritable: true },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: sourceMint, isSigner: false, isWritable: false },
      { pubkey: destMint, isSigner: false, isWritable: false },
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: JUPITER_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: JUPITER_AGGREGATOR_PROGRAM_ID, isSigner: false, isWritable: false },
      // Remaining AMM account sentinel
      { pubkey: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', isSigner: false, isWritable: false },
    ],
    data,
  };
}

test('selectLongtailTarget selects rank-1 OTK from proof/gates/lt1.json and skips when no token is named', () => {
  const lt1 = JSON.parse(readFileSync(resolve(root, 'proof/gates/lt1.json'), 'utf8'));
  const selected = selectLongtailTarget(lt1);
  assert.equal(selected.skip, false);
  assert.equal(selected.token.symbol, 'OTK');
  assert.equal(selected.token.mint, 'octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ');
  assert.equal(selected.token.decimals, 9);

  assert.equal(selectLongtailTarget(null).skip, true);
  assert.equal(selectLongtailTarget({ status: 'FAIL', candidates: [] }).skip, true);
  assert.equal(selectLongtailTarget({ status: 'PASS', recommended: null, candidates: [] }).skip, true);

  const skippedProof = buildSkippedProof({ reason: 'G-LT1 named no qualifying long-tail token' });
  assert.equal(skippedProof.status, 'SKIPPED');
  assert.equal(skippedProof.spent.lamports, '0');
  assert.equal(skippedProof.spent.usdc, '0');
  assert.deepEqual(proofEntries(skippedProof, 'proof/rig-longtail.json'), []);
});

test('mint authority and freeze authority checks fail closed when either authority is set', () => {
  const expected = { decimals: 9 };
  const cleanBytes = makeMintAccountBytes({ decimals: 9 });
  const cleanAcct = { owner: TOKEN_PROGRAM, lamports: 1_461_600, data: [cleanBytes.toString('base64'), 'base64'] };
  const cleanCheck = verifyLongtailMintForPurchase(cleanAcct, expected);
  assert.equal(cleanCheck.ok, true);
  assert.equal(cleanCheck.mintState.mintAuthority, null);
  assert.equal(cleanCheck.mintState.freezeAuthority, null);

  const authKey = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey.toBase58();
  const withMintAuth = {
    owner: TOKEN_PROGRAM,
    lamports: 1_461_600,
    data: [makeMintAccountBytes({ decimals: 9, mintAuthority: authKey }).toString('base64'), 'base64'],
  };
  const mintCheck = verifyLongtailMintForPurchase(withMintAuth, expected);
  assert.equal(mintCheck.ok, false);
  assert(mintCheck.reasons.some((r) => r.includes('MINT_AUTHORITY_SET')));

  const withFreezeAuth = {
    owner: TOKEN_PROGRAM,
    lamports: 1_461_600,
    data: [makeMintAccountBytes({ decimals: 9, freezeAuthority: authKey }).toString('base64'), 'base64'],
  };
  const freezeCheck = verifyLongtailMintForPurchase(withFreezeAuth, expected);
  assert.equal(freezeCheck.ok, false);
  assert(freezeCheck.reasons.some((r) => r.includes('FREEZE_AUTHORITY_SET')));

  const wrongDecimals = decodeMintAccount(cleanAcct);
  assert.equal(wrongDecimals.decimals, 9);
  assert.equal(verifyLongtailMintForPurchase(cleanAcct, { decimals: 6 }).ok, false);
});

test('price impact uses exact decimals and stops above 3%', () => {
  const ok = evaluatePriceImpact('0.010791666480766902');
  assert.equal(ok.exceedsLimit, false);
  assert.equal(ok.percent, '1.0792');

  assert.equal(evaluatePriceImpact('0.03').exceedsLimit, false);
  assert.equal(evaluatePriceImpact('0.030001').exceedsLimit, true);
  assert.equal(evaluatePriceImpact('1.5e-2').exceedsLimit, false);
  assert.equal(evaluatePriceImpact('3.1e-2').exceedsLimit, true);
  assert.equal(evaluatePriceImpact('-0.002').exceedsLimit, false);
  assert.throws(() => evaluatePriceImpact(null), /missing priceImpactPct/);
  assert.throws(() => evaluatePriceImpact('NaN'), /invalid unsigned decimal/);
});

test('spending caps and priority fee limits are enforced strictly', () => {
  withinCap({ lamports: CAPS.lamports - 5_000n, usdc: 0n }, { lamports: 5_000n, usdc: CAPS.usdc });
  assert.throws(() => withinCap({ lamports: CAPS.lamports, usdc: 0n }, { lamports: 1n, usdc: 0n }), /lamports/);
  assert.throws(() => withinCap({ lamports: 0n, usdc: CAPS.usdc }, { lamports: 0n, usdc: 1n }), /usdc/);
  assert.throws(() => withinCap({ lamports: 0n, usdc: 0n }, { lamports: -1n, usdc: 0n }), /negative/);
  assert.throws(() => exact(Number.MAX_SAFE_INTEGER + 1), /unsafe/);

  assert.equal(priorityFeeLamports(400_000, 10_000), 4_000n);
  assert.equal(priorityFeeLamports(200_000, 100_000), MAX_PRIORITY_FEE_LAMPORTS);
  assert.throws(() => priorityFeeLamports(400_000, 60_000), /priority fee/);
});

test('dual-RPC read enforces keyless endpoints, ignores rentEpoch differences, and stops on data mismatch', async () => {
  assert.throws(() => rpc('https://unapproved.invalid'), /keyless/);
  const clientA = async () => ({
    context: { slot: 100 },
    value: [{ owner: TOKEN_PROGRAM, lamports: 5000, executable: false, rentEpoch: 1, data: ['AQ==', 'base64'] }],
  });
  const clientB = async () => ({
    context: { slot: 101 },
    value: [{ owner: TOKEN_PROGRAM, lamports: 5000, executable: false, rentEpoch: 2, data: ['AQ==', 'base64'] }],
  });
  const agreed = await readBoth([clientA, clientB], ['acct1'], { sleepImpl: async () => {} });
  assert.deepEqual(agreed.slots, [100, 101]);
  assert.equal(agreed.accounts[0].data, 'AQ==');

  const clientMismatch = async () => ({
    context: { slot: 102 },
    value: [{ owner: TOKEN_PROGRAM, lamports: 5000, executable: false, data: ['Ag==', 'base64'] }],
  });
  await assert.rejects(
    () => readBoth([clientA, clientMismatch], ['acct1'], { sleepImpl: async () => {} }),
    /ENDPOINT_MISMATCH/,
  );
});

test('buildPlainWalletSwap validates, strips, decodes, falls back to direct, and stops on >3% impact', async () => {
  const otkMint = 'octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ';
  const token = { mint: otkMint, symbol: 'OTK', name: 'Octokn', decimals: 9 };
  const quotedOut = 10_500_000_000_000n;
  const swapIx = makeSharedAccountsRouteIx({
    user: RIG_ADDRESS,
    sourceMint: USDC_MINT,
    destMint: otkMint,
    inAmount: SWAP_USDC_RAW,
    quotedOutAmount: quotedOut,
    slippageBps: SLIPPAGE_BPS,
  });

  // Case 1: Routed returns unsafe instruction, retries once with onlyDirectRoutes=true and succeeds.
  let calls = 0;
  const fallbackClient = {
    async quote(params) {
      calls++;
      return {
        inputMint: USDC_MINT,
        inAmount: SWAP_USDC_RAW.toString(),
        outputMint: otkMint,
        outAmount: quotedOut.toString(),
        otherAmountThreshold: minimumOutRaw(quotedOut, SLIPPAGE_BPS).toString(),
        swapMode: 'ExactIn',
        slippageBps: SLIPPAGE_BPS,
        platformFee: null,
        priceImpactPct: params.onlyDirectRoutes ? '0.018' : '0.011',
        routePlan: [
          {
            swapInfo: {
              ammKey: 'Df7vWhJQXNvtQACxiDBFYba8ogaAi7oqTGvsW7jYphHD',
              label: 'Whirlpool',
              inputMint: USDC_MINT,
              outputMint: otkMint,
              inAmount: SWAP_USDC_RAW.toString(),
              outAmount: quotedOut.toString(),
            },
            percent: 100,
          },
        ],
      };
    },
    async swapInstructions(params) {
      calls++;
      const isDirect = params.quoteResponse.priceImpactPct === '0.018';
      return {
        computeBudgetInstructions: [
          { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: 'Aw==' },
        ],
        setupInstructions: [],
        swapInstruction: swapIx,
        cleanupInstruction: null,
        otherInstructions: isDirect
          ? []
          : [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [], data: 'AQ==' }],
        addressLookupTableAddresses: [],
      };
    },
    requestCount: () => calls,
  };

  const result = await buildPlainWalletSwap({
    client: fallbackClient,
    userAddress: RIG_ADDRESS,
    token,
  });
  assert.equal(result.attempt, 'direct-fallback');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].ok, false);
  assert.equal(result.attempts[1].ok, true);
  assert.equal(result.decoded.variant, 'shared_accounts_route');
  assert.equal(result.decoded.inAmountRaw, SWAP_USDC_RAW.toString());
  assert.equal(result.frozenMinOutRaw, minimumOutRaw(quotedOut, SLIPPAGE_BPS).toString());
  assert.equal(result.prepared.stripped.computeBudgetCount, 1);

  // Case 2: Impact > 3% stops immediately without requesting swap-instructions or retrying.
  let highImpactCalls = 0;
  const highImpactClient = {
    async quote() {
      highImpactCalls++;
      return {
        inputMint: USDC_MINT,
        inAmount: SWAP_USDC_RAW.toString(),
        outputMint: otkMint,
        outAmount: quotedOut.toString(),
        otherAmountThreshold: minimumOutRaw(quotedOut, SLIPPAGE_BPS).toString(),
        swapMode: 'ExactIn',
        slippageBps: SLIPPAGE_BPS,
        platformFee: null,
        priceImpactPct: '0.035',
        routePlan: [
          {
            swapInfo: {
              ammKey: 'Df7vWhJQXNvtQACxiDBFYba8ogaAi7oqTGvsW7jYphHD',
              label: 'Whirlpool',
              inputMint: USDC_MINT,
              outputMint: otkMint,
              inAmount: SWAP_USDC_RAW.toString(),
              outAmount: quotedOut.toString(),
            },
            percent: 100,
          },
        ],
      };
    },
    async swapInstructions() {
      throw new Error('must not request swapInstructions when impact exceeds 3%');
    },
    requestCount: () => highImpactCalls,
  };
  await assert.rejects(
    () => buildPlainWalletSwap({ client: highImpactClient, userAddress: RIG_ADDRESS, token }),
    /PRICE_IMPACT_EXCEEDED/,
  );
  assert.equal(highImpactCalls, 1);
});

test('vault ATA creation, whole OTK transfer, and rig ATA close execute cleanly in LiteSVM', () => {
  const svm = makeSvm({ programs: [] });
  const rig = Keypair.fromSeed(new Uint8Array(32).fill(11));
  const vault = new PublicKey(REHEARSAL_VAULT);
  const mint = Keypair.fromSeed(new Uint8Array(32).fill(22)).publicKey;
  const decimals = 9;
  const purchasedRaw = 10_522_518_523_266n;

  svm.airdrop(rig.publicKey, 100_000_000n);
  const mintBytes = makeMintAccountBytes({ decimals, supply: 1_000_000_000_000_000n });
  svm.setAccount(mint, {
    lamports: 1_461_600n,
    data: mintBytes,
    owner: TOKEN_PROGRAM_ID,
    executable: false,
  });

  const rigAta = getAssociatedTokenAddressSync(mint, rig.publicKey, false, TOKEN_PROGRAM_ID);
  requireSuccess(
    sendV0(svm, rig, [rig], [createAssociatedTokenAccountIdempotentInstruction(rig.publicKey, rigAta, rig.publicKey, mint)]),
  );
  advance(svm);
  const rigAtaAcct = svm.getAccount(rigAta);
  rigAtaAcct.data.writeBigUInt64LE(purchasedRaw, 64);
  svm.setAccount(rigAta, rigAtaAcct);

  const rigLamportsBeforeTransfer = BigInt(svm.getAccount(rig.publicKey).lamports);

  const { vaultAta, instructions } = buildVaultTransferInstructions({
    rigPubkey: rig.publicKey,
    vaultPubkey: vault,
    mintPubkey: mint,
    amountRaw: purchasedRaw,
    decimals,
    createVaultAta: true,
    closeRigAta: true,
  });
  assert.equal(vaultAta.toBase58(), associatedTokenAddress(vault.toBase58(), mint.toBase58(), TOKEN_PROGRAM));

  const { transaction } = compileBoundedV0Tx({
    payerKey: rig.publicKey,
    recentBlockhash: svm.latestBlockhash(),
    instructions,
    computeUnitLimit: 100_000,
    microLamports: 10_000,
  });
  transaction.sign([rig]);
  const res = svm.sendTransaction(transaction);
  assert(!('err' in res), `LiteSVM transfer failed: ${'err' in res ? res.toString() : ''}`);
  advance(svm);

  const vaultAcct = svm.getAccount(vaultAta);
  assert(vaultAcct, 'vault OTK ATA must exist');
  const decodedVault = decodeTokenAccount(
    { owner: vaultAcct.owner.toBase58(), lamports: vaultAcct.lamports, data: [vaultAcct.data.toString('base64'), 'base64'] },
    mint.toBase58(),
    vault.toBase58(),
    TOKEN_PROGRAM,
  );
  assert.equal(decodedVault.amount, purchasedRaw);

  const closedRigAta = svm.getAccount(rigAta);
  assert(!closedRigAta || closedRigAta.lamports === 0, 'rig OTK ATA should be closed after sweep');

  // Vault ATA rent paid and rig ATA rent reclaimed cancel out; only tx fee leaves rig.
  const rigLamportsAfterTransfer = BigInt(svm.getAccount(rig.publicKey).lamports);
  const transferNetSolOutflow = rigLamportsBeforeTransfer - rigLamportsAfterTransfer;
  assert(transferNetSolOutflow > 0n && transferNetSolOutflow <= 25_000n, `unexpected transfer net lamports ${transferNetSolOutflow}`);
});

test('proof signature annotations match scripts/verify/files.mjs requirements', () => {
  const sig1 = '24FhfeYD5j6o2oJ7LbXYHtNAbU6Vj9ZW2aB6FoqSDaVvdUaCp4axHXNkfs68EmnunxhQXERwecDaicCCrc7ziMrZ';
  const sig2 = '3egssn4nWQM5vRmDxTTFVnXprPpgHmdyf8j9HNdybA4CK1GJJRFEwMKuA4HFsMsLmGkN1bRezcpwbg4fZpQDxgzc';
  const doc = {
    task: 'F-06d',
    status: 'PASS',
    endpoints: [...ENDPOINTS],
    rig: RIG_ADDRESS,
    purchase: {
      signature: sig1,
      programId: JUPITER_AGGREGATOR_PROGRAM_ID,
      signer: RIG_ADDRESS,
      expectedError: null,
    },
    transfer: {
      signature: sig2,
      programId: TOKEN_PROGRAM,
      signer: RIG_ADDRESS,
      expectedError: null,
    },
    transactions: [
      { name: 'swap-usdc-to-otk', signature: sig1, programId: JUPITER_AGGREGATOR_PROGRAM_ID, signer: RIG_ADDRESS, expectedError: null },
      { name: 'transfer-otk-to-vault', signature: sig2, programId: TOKEN_PROGRAM, signer: RIG_ADDRESS, expectedError: null },
    ],
  };
  const entries = proofEntries(doc, 'proof/rig-longtail.json');
  assert.equal(entries.length, 4);
  assert(entries.every((e) => e.expectedError === null && e.signer === RIG_ADDRESS));
});
