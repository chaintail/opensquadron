import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  USDC_MINT,
  assertDualRpcEqual,
  assertNoSecrets,
  buildProofDocument,
  computeRiskProjection,
  createPacedBudget,
  decodeMintAccount,
  encodeBase58,
  evaluateCandidate,
  expandUnsignedDecimal,
  parseJupiterImpact,
  parseWireJson,
  rankCandidates,
  redact,
} from './core.mjs';

function makeMintBuffer({
  mintAuthority = null,
  supply = 1_000_000_000n,
  decimals = 6,
  isInitialized = true,
  freezeAuthority = null,
  extensions = [],
}) {
  const base = Buffer.alloc(82, 0);
  if (mintAuthority) {
    base.writeUInt32LE(1, 0);
    mintAuthority.copy(base, 4, 0, 32);
  }
  base.writeBigUInt64LE(supply, 36);
  base[44] = decimals;
  base[45] = isInitialized ? 1 : 0;
  if (freezeAuthority) {
    base.writeUInt32LE(1, 46);
    freezeAuthority.copy(base, 50, 0, 32);
  }
  if (extensions.length === 0) return base;
  const pad = Buffer.alloc(165 - 82, 0);
  const accountType = Buffer.from([1]); // AccountType::Mint
  const tlvs = extensions.map(({ typeId, payload }) => {
    const hdr = Buffer.alloc(4);
    hdr.writeUInt16LE(typeId, 0);
    hdr.writeUInt16LE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  });
  return Buffer.concat([base, pad, accountType, ...tlvs]);
}

const DUMMY_KEY_BYTES = Buffer.alloc(32, 7);
const DUMMY_KEY_B58 = encodeBase58(DUMMY_KEY_BYTES);

test('decodeMintAccount accepts classic SPL Token mint with revoked authorities', () => {
  const buf = makeMintBuffer({ decimals: 9, supply: 500_000_000_000n });
  const res = decodeMintAccount({ owner: TOKEN_PROGRAM_ID, dataBase64: buf.toString('base64') });
  assert.equal(res.eligible, true);
  assert.equal(res.tokenProgramLabel, 'spl-token');
  assert.equal(res.decimals, 9);
  assert.equal(res.supplyRaw, '500000000000');
  assert.equal(res.mintAuthority, null);
  assert.equal(res.freezeAuthority, null);
  assert.equal(res.hasTransferFee, false);
  assert.equal(res.hasTransferHook, false);
});

test('decodeMintAccount rejects active freeze authority', () => {
  const buf = makeMintBuffer({ freezeAuthority: DUMMY_KEY_BYTES });
  const res = decodeMintAccount({ owner: TOKEN_PROGRAM_ID, dataBase64: buf.toString('base64') });
  assert.equal(res.eligible, false);
  assert.equal(res.freezeAuthority, DUMMY_KEY_B58);
  assert.ok(res.rejectionReasons.some((r) => r.includes('freeze authority')));
});

test('decodeMintAccount rejects Token-2022 TransferFeeConfig, TransferHook, PermanentDelegate, and Frozen default state', () => {
  const withFee = makeMintBuffer({ extensions: [{ typeId: 1, payload: Buffer.alloc(108, 0) }] });
  const rFee = decodeMintAccount({ owner: TOKEN_2022_PROGRAM_ID, dataBase64: withFee.toString('base64') });
  assert.equal(rFee.eligible, false);
  assert.equal(rFee.hasTransferFee, true);
  assert.equal(rFee.hasTransferHook, false);

  const withHook = makeMintBuffer({ extensions: [{ typeId: 14, payload: Buffer.alloc(64, 0) }] });
  const rHook = decodeMintAccount({ owner: TOKEN_2022_PROGRAM_ID, dataBase64: withHook.toString('base64') });
  assert.equal(rHook.eligible, false);
  assert.equal(rHook.hasTransferHook, true);

  const withDelegate = makeMintBuffer({ extensions: [{ typeId: 12, payload: Buffer.alloc(32, 0) }] });
  const rDel = decodeMintAccount({ owner: TOKEN_2022_PROGRAM_ID, dataBase64: withDelegate.toString('base64') });
  assert.equal(rDel.eligible, false);

  const withFrozen = makeMintBuffer({ extensions: [{ typeId: 6, payload: Buffer.from([2]) }] });
  const rFrozen = decodeMintAccount({ owner: TOKEN_2022_PROGRAM_ID, dataBase64: withFrozen.toString('base64') });
  assert.equal(rFrozen.eligible, false);
  assert.equal(rFrozen.defaultAccountStateFrozen, true);

  const benignMeta = makeMintBuffer({
    extensions: [
      { typeId: 18, payload: Buffer.alloc(64, 0) }, // MetadataPointer
      { typeId: 19, payload: Buffer.alloc(32, 0) }, // TokenMetadata
    ],
  });
  const rMeta = decodeMintAccount({ owner: TOKEN_2022_PROGRAM_ID, dataBase64: benignMeta.toString('base64') });
  assert.equal(rMeta.eligible, true);
  assert.equal(rMeta.token2022Extensions.length, 2);
});

test('assertDualRpcEqual succeeds on byte-equal accounts and stops on mismatch', () => {
  const a = { owner: TOKEN_PROGRAM_ID, lamports: '1461600', executable: false, dataBase64: 'AAAA' };
  const b = { owner: TOKEN_PROGRAM_ID, lamports: '1461600', executable: false, dataBase64: 'AAAA' };
  const checked = assertDualRpcEqual(a, b, 'mint-x');
  assert.equal(checked.account.owner, TOKEN_PROGRAM_ID);
  assert.equal(checked.dataSha256.length, 64);

  assert.throws(
    () => assertDualRpcEqual(a, { ...b, dataBase64: 'AAAB' }, 'mint-x'),
    /ENDPOINT_MISMATCH/,
  );
});

test('parseWireJson and expandUnsignedDecimal preserve exact financial decimals', () => {
  const parsed = parseWireJson('{"price": 1.25e-5, "reserve": 2450.1234567890123}');
  assert.equal(parsed.price, '1.25e-5');
  assert.equal(expandUnsignedDecimal(parsed.price), '0.0000125');
  assert.equal(expandUnsignedDecimal(parsed.reserve), '2450.1234567890123');
});

test('parseJupiterImpact checks 1.5%..3.0% fraction band exactly', () => {
  assert.equal(parseJupiterImpact('0.015').inTargetBand, true);
  assert.equal(parseJupiterImpact('0.0225').percent, '2.25');
  assert.equal(parseJupiterImpact('0.03').inTargetBand, true);
  assert.equal(parseJupiterImpact('0.014999').inTargetBand, false);
  assert.equal(parseJupiterImpact('0.030001').inTargetBand, false);
  assert.equal(parseJupiterImpact('-0.02').inTargetBand, false);
});

test('computeRiskProjection matches @opensquadron/risk pool impact and tranche math', () => {
  const mint = 'Mint111111111111111111111111111111111111111';
  const proj = computeRiskProjection({
    mint,
    pools: [{
      address: 'Poo1111111111111111111111111111111111111111',
      dex: 'raydium',
      baseMint: mint,
      quoteMint: USDC_MINT,
      reserveUsd: '2000',
      volume24hUsd: '1500',
    }],
  });
  assert.equal(proj.tokenSideReserveUsd, '1000');
  assert.equal(proj.demo.modelImpactBps, '243.9025');
  assert.equal(proj.demo.capBinds, true);
  assert.equal(proj.demo.tranchesAtCap, 3);
  assert.equal(proj.demo.liquidityAdjustedUsd, '24.3902');
});

test('rankCandidates orders best candidate first and buildProofDocument never pads empty/short lists', () => {
  const makeCandidate = (id, overrides = {}) => {
    const mint = `Mint${id}11111111111111111111111111111111111111`;
    const pool = {
      address: `Poo1${id}11111111111111111111111111111111111111`,
      dex: 'raydium',
      baseMint: mint,
      quoteMint: USDC_MINT,
      reserveUsd: overrides.reserveUsd ?? '2500',
      volume24hUsd: overrides.volume24hUsd ?? '2000',
    };
    return {
      mint,
      symbol: `TK${id}`,
      name: `Token ${id}`,
      decimals: 6,
      coingecko: {
        network: 'solana',
        coinId: overrides.coinId ?? null,
        simplePriceUsd: overrides.simplePriceUsd ?? null,
        primaryPool: pool,
        pools: [pool],
        tokenInfo: { isHoneypot: 'no' },
      },
      cmc: {
        served: overrides.cmcServed ?? false,
        id: overrides.cmcServed ? 9999 : null,
      },
      jupiter: {
        demoBuy: { priceImpactPct: overrides.buyImpact ?? '0.021' },
        demoSellRoundTrip: { outAmountRaw: '23800000', priceImpactPct: overrides.sellImpact ?? '0.022' },
        roundTripRecoveryPct: overrides.recovery ?? '95.2',
      },
      onChain: {
        verifiedEqual: true,
        eligible: overrides.eligible ?? true,
        rejectionReasons: overrides.eligible === false ? ['active freeze authority'] : [],
        tokenProgram: overrides.tokenProgram ?? TOKEN_PROGRAM_ID,
        mintAuthority: overrides.mintAuthority ?? null,
        freezeAuthority: null,
      },
      riskModel: computeRiskProjection({ mint, pools: [pool] }),
    };
  };

  const best = makeCandidate('A', { simplePriceUsd: '0.1', coinId: 'tok-a', cmcServed: true, reserveUsd: '2400' });
  const second = makeCandidate('B', { simplePriceUsd: null, cmcServed: false, reserveUsd: '2400' });
  const disqualified = makeCandidate('C', { eligible: false });

  assert.equal(evaluateCandidate(disqualified).qualified, false);
  const ranked = rankCandidates([second, disqualified, best]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].symbol, 'TKA');
  assert.equal(ranked[0].rank, 1);
  assert.equal(ranked[1].symbol, 'TKB');
  assert.equal(ranked[1].rank, 2);

  const { doc } = buildProofDocument({
    readAtUtc: '2026-12-04T23:00:00.000Z',
    rpcEndpoints: ['https://a.example', 'https://b.example'],
    budgets: {},
    rankedCandidates: ranked,
    screenedSummary: {},
  });
  assert.equal(doc.status, 'PASS');
  assert.equal(doc.qualifiedCount, 2);
  assert.equal(doc.candidates.length, 2);
  assert.ok(doc.shortlistNote.includes('not padded'));

  const empty = buildProofDocument({
    readAtUtc: '2026-12-04T23:00:00.000Z',
    rpcEndpoints: ['https://a.example', 'https://b.example'],
    budgets: {},
    rankedCandidates: [],
    screenedSummary: {},
  });
  assert.equal(empty.doc.status, 'FAIL');
  assert.equal(empty.doc.recommended, null);
  assert.equal(empty.doc.candidates.length, 0);
});

test('createPacedBudget enforces min spacing, request cap, and credit cap', async () => {
  let t = 0;
  const stamps = [];
  const budget = createPacedBudget({
    name: 'test',
    maxRequests: 3,
    maxCredits: 2,
    minGapMs: 1500,
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  await budget.acquire(1); stamps.push(t); budget.recordCredits(1);
  await budget.acquire(1); stamps.push(t); budget.recordCredits(1);
  assert.ok(stamps[1] - stamps[0] >= 1500);
  await assert.rejects(() => budget.acquire(1), /credit budget/);
});

test('redact and assertNoSecrets prevent credential leakage', () => {
  const secret = 'super-secret-api-key-12345';
  assert.equal(redact(`err ${secret}`, [secret]), 'err [redacted]');
  assert.throws(() => assertNoSecrets(`{"x":"${secret}"}`, [secret]), /SECRET_LEAK_GUARD/);
});

test('committed proof/gates/lt1.json satisfies all G-LT1 acceptance invariants offline', () => {
  const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  const doc = JSON.parse(readFileSync(resolve(root, 'proof/gates/lt1.json'), 'utf8'));
  const rig = JSON.parse(readFileSync(resolve(root, 'proof/rig.json'), 'utf8'));

  assert.equal(doc.gate, 'G-LT1');
  assert.equal(doc.status, 'PASS');
  assert.ok(doc.candidates.length >= 1 && doc.candidates.length <= 3);
  assert.equal(doc.qualifiedCount, doc.candidates.length);
  assert.deepEqual(doc.endpoints.rpc, rig.endpoints);
  assert.ok(doc.budgets.coingecko.cumulativeTaskRequests <= 80);
  assert.ok(doc.budgets.cmc.cumulativeTaskCredits <= 20);
  assert.ok(doc.budgets.jupiter.cumulativeTaskRequests <= 80);
  assert.equal(doc.recommended.mint, doc.candidates[0].mint);

  for (const [idx, c] of doc.candidates.entries()) {
    assert.equal(c.rank, idx + 1);
    const ev = evaluateCandidate(c);
    assert.equal(ev.qualified, true, `candidate ${c.symbol} failed: ${ev.failures.join(', ')}`);
    assert.equal(c.coingecko.network, 'solana');
    assert.equal(c.onChain.verifiedEqual, true);
    assert.deepEqual(c.onChain.endpoints, rig.endpoints);
    assert.equal(c.onChain.freezeAuthority, null);
    assert.equal(c.onChain.hasTransferFee, false);
    assert.equal(c.onChain.hasTransferHook, false);
    assert.equal(parseJupiterImpact(c.jupiter.demoBuy.priceImpactPct).inTargetBand, true);
    assert.equal(typeof c.cmc.served, 'boolean');
  }
});
