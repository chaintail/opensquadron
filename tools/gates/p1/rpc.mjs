// Public keyless dual-endpoint Solana RPC helpers with HTTP 429 backoff, byte-verified reads,
// pre-send simulation, spending cap checks, and finalized confirmation for G-P1.
import { createHash } from 'node:crypto';
import { AddressLookupTableAccount, PublicKey } from '@solana/web3.js';
import {
  BPF_LOADER_UPGRADEABLE,
  ENDPOINTS,
  PERC,
  RIG_DEFAULTS,
  SQUADS_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  CAPS,
  checkSpendingCap,
  extractRigTxDelta,
  formatMarketSummary,
  parseAmmCtx,
  parseMarket,
  parseMultisig,
  parsePortfolio,
  parsePythFeed,
  parseTokenAccount,
  summarizeOwnerScan,
} from './lib.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function rpcCall(endpoint, method, params, { maxAttempts = 8, timeoutMs = 20_000 } = {}) {
  let delayMs = 600;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: attempt, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delayMs + Math.floor(Math.random() * 250);
        lastError = new Error(`${endpoint} ${method}: HTTP ${response.status}`);
        if (attempt < maxAttempts) {
          await sleep(wait);
          delayMs = Math.min(delayMs * 2, 10_000);
          continue;
        }
        throw lastError;
      }
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`${endpoint} ${method}: HTTP ${response.status} non-JSON response`);
      }
      if (!response.ok || body.error) {
        const errMsg = body?.error ? `${body.error.code}: ${body.error.message}` : `HTTP ${response.status}`;
        // Retry transient node-behind / rate-limit RPC errors
        if (attempt < maxAttempts && /429|Too many requests|Node is behind|Try again/i.test(errMsg)) {
          await sleep(delayMs);
          delayMs = Math.min(delayMs * 2, 10_000);
          continue;
        }
        const err = new Error(`${endpoint} ${method}: ${errMsg}`);
        err.httpStatus = response.status;
        err.rpcError = body?.error ?? null;
        throw err;
      }
      return body.result;
    } catch (error) {
      lastError = error;
      if (error.httpStatus === 403 || (error.rpcError && !/429|Node is behind|Try again/i.test(error.message))) {
        throw error;
      }
      if (attempt < maxAttempts) {
        await sleep(delayMs + Math.floor(Math.random() * 250));
        delayMs = Math.min(delayMs * 2, 10_000);
      }
    }
  }
  throw lastError;
}

// Chunk getMultipleAccounts into batches of 5 so publicnode never rejects batch size.
export async function getMultipleAccountsChunked(
  endpoint,
  addresses,
  { commitment = 'confirmed', dataSlice = undefined, batchSize = 5 } = {},
) {
  const results = [];
  const slots = [];
  for (let i = 0; i < addresses.length; i += batchSize) {
    const chunk = addresses.slice(i, i + batchSize);
    const cfg = { encoding: 'base64', commitment };
    if (dataSlice) cfg.dataSlice = dataSlice;
    const res = await rpcCall(endpoint, 'getMultipleAccounts', [chunk, cfg]);
    slots.push(res.context.slot);
    for (const v of res.value) {
      if (!v) {
        results.push(null);
      } else {
        const data = Buffer.from(v.data[0], 'base64');
        results.push({
          lamports: BigInt(v.lamports),
          owner: v.owner,
          executable: Boolean(v.executable),
          data,
          dataSha256: sha256(data),
        });
      }
    }
  }
  return { slots, slot: Math.min(...slots), accounts: results };
}

function accountsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.lamports === b.lamports &&
    a.owner === b.owner &&
    a.executable === b.executable &&
    a.data.length === b.data.length &&
    a.data.equals(b.data)
  );
}

// Read accounts from BOTH public endpoints and require exact byte-for-byte agreement.
// Retries up to maxAttempts if one endpoint is slightly behind minSlot or mid-slot propagation.
export async function readVerifiedAccounts(
  addresses,
  { commitment = 'finalized', minSlot = 0, maxAttempts = 10, endpoints = ENDPOINTS } = {},
) {
  let lastMismatch = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const [r0, r1] = await Promise.all([
      getMultipleAccountsChunked(endpoints[0], addresses, { commitment }),
      getMultipleAccountsChunked(endpoints[1], addresses, { commitment }),
    ]);
    const behind = r0.slot < minSlot || r1.slot < minSlot;
    let mismatch = null;
    for (let i = 0; i < addresses.length; i++) {
      if (!accountsEqual(r0.accounts[i], r1.accounts[i])) {
        mismatch = {
          address: addresses[i],
          slot0: r0.slot,
          slot1: r1.slot,
          a0: r0.accounts[i] ? { lamports: String(r0.accounts[i].lamports), owner: r0.accounts[i].owner, sha: r0.accounts[i].dataSha256 } : null,
          a1: r1.accounts[i] ? { lamports: String(r1.accounts[i].lamports), owner: r1.accounts[i].owner, sha: r1.accounts[i].dataSha256 } : null,
        };
        break;
      }
    }
    if (!behind && !mismatch) {
      return {
        slots: [r0.slot, r1.slot],
        accounts: r0.accounts,
      };
    }
    lastMismatch = mismatch ?? { reason: `endpoint behind minSlot=${minSlot}`, slots: [r0.slot, r1.slot] };
    if (attempt < maxAttempts) await sleep(1200);
  }
  throw new Error(`Two-endpoint account verification mismatch: ${JSON.stringify(lastMismatch)}`);
}

// Build a verified two-endpoint connection shim for @sqds/multisig vaultTransactionExecute.
export function createVerifiedConnectionShim({ commitment = 'finalized', minSlot = 0, endpoints = ENDPOINTS } = {}) {
  return {
    async getAccountInfo(pubkey) {
      const { accounts } = await readVerifiedAccounts([pubkey.toBase58()], { commitment, minSlot, endpoints });
      const acc = accounts[0];
      if (!acc) return null;
      return {
        lamports: Number(acc.lamports),
        owner: new PublicKey(acc.owner),
        executable: acc.executable,
        data: Buffer.from(acc.data),
        rentEpoch: 0,
      };
    },
    async getAccountInfoAndContext(pubkey) {
      const { slots, accounts } = await readVerifiedAccounts([pubkey.toBase58()], { commitment, minSlot, endpoints });
      const acc = accounts[0];
      return {
        context: { slot: Math.min(slots[0], slots[1]) },
        value: acc
          ? {
              lamports: Number(acc.lamports),
              owner: new PublicKey(acc.owner),
              executable: acc.executable,
              data: Buffer.from(acc.data),
              rentEpoch: 0,
            }
          : null,
      };
    },
    async getAddressLookupTable(pubkey) {
      const { slots, accounts } = await readVerifiedAccounts([pubkey.toBase58()], { commitment, minSlot, endpoints });
      const acc = accounts[0];
      return {
        context: { slot: Math.min(slots[0], slots[1]) },
        value: acc
          ? new AddressLookupTableAccount({
              key: pubkey,
              state: AddressLookupTableAccount.deserialize(acc.data),
            })
          : null,
      };
    },
  };
}

// Read live Percolator market state and program deploy slots from BOTH endpoints.
export async function readLivePercolatorState(endpoints = ENDPOINTS) {
  const perEndpoint = [];
  const baseAddrs = [
    PERC.btcMarket.toBase58(),
    PERC.ethMarket.toBase58(),
    PERC.ammCtx.toBase58(),
    PERC.lpPortfolio.toBase58(),
    PERC.btcFeed.toBase58(),
    PERC.ethFeed.toBase58(),
    PERC.core.toBase58(),
    PERC.matcher.toBase58(),
    PERC.adapter.toBase58(),
  ];

  for (const endpoint of endpoints) {
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const res = await getMultipleAccountsChunked(endpoint, baseAddrs, { commitment: 'confirmed', batchSize: 5 });
    const [btcAcc, ethAcc, ctxAcc, lpAcc, btcFeedAcc, ethFeedAcc, coreProg, matcherProg, adapterProg] = res.accounts;
    if (!btcAcc || !ethAcc || !ctxAcc || !lpAcc || !btcFeedAcc || !ethFeedAcc) {
      throw new Error(`Missing Percolator state account on ${endpoint}`);
    }
    if (btcAcc.owner !== PERC.core.toBase58() || ethAcc.owner !== PERC.core.toBase58()) {
      throw new Error(`Percolator market owner mismatch on ${endpoint}`);
    }
    if (!coreProg?.executable || !matcherProg?.executable || !adapterProg?.executable) {
      throw new Error(`Percolator program missing or not executable on ${endpoint}`);
    }
    const pdAddrs = [coreProg, matcherProg, adapterProg].map((p) => {
      if (p.owner !== BPF_LOADER_UPGRADEABLE.toBase58() || p.data.length < 36 || p.data.readUInt32LE(0) !== 2) {
        throw new Error(`Unexpected upgradeable program account on ${endpoint}`);
      }
      return new PublicKey(p.data.subarray(4, 36)).toBase58();
    });
    const pdRes = await getMultipleAccountsChunked(endpoint, pdAddrs, {
      commitment: 'confirmed',
      dataSlice: { offset: 0, length: 16 },
      batchSize: 5,
    });
    const deploySlots = {
      core: pdRes.accounts[0].data.readBigUInt64LE(4),
      matcher: pdRes.accounts[1].data.readBigUInt64LE(4),
      adapter: pdRes.accounts[2].data.readBigUInt64LE(4),
    };
    const slot = BigInt(res.slot);
    const btcMarket = parseMarket(btcAcc.data);
    const ethMarket = parseMarket(ethAcc.data);
    const ammCtx = parseAmmCtx(ctxAcc.data);
    const lp = parsePortfolio(lpAcc.data);
    const btcFeed = parsePythFeed(btcFeedAcc.data);
    const ethFeed = parsePythFeed(ethFeedAcc.data);

    const btcSummary = formatMarketSummary(btcMarket, slot, lp, ammCtx.paused);
    const ethSummary = formatMarketSummary(ethMarket, slot, lp, ammCtx.paused);

    perEndpoint.push({
      endpoint,
      slot: String(slot),
      ammPaused: ammCtx.paused,
      deploySlots: {
        core: String(deploySlots.core),
        matcher: String(deploySlots.matcher),
        adapter: String(deploySlots.adapter),
      },
      pinsMatch:
        deploySlots.core === PERC.deploySlots.core &&
        deploySlots.matcher === PERC.deploySlots.matcher &&
        deploySlots.adapter === PERC.deploySlots.adapter,
      btc: btcSummary,
      eth: ethSummary,
      pythAgeSec: {
        btc: String(nowSec - btcFeed.publishTime),
        eth: String(nowSec - ethFeed.publishTime),
      },
      _raw: { btcMarket, ethMarket, ammCtx, lp, slot },
    });
  }

  // Cross-check agreement between both endpoints on all decision-relevant facts.
  const [e0, e1] = perEndpoint;
  if (!e0.pinsMatch || !e1.pinsMatch) {
    throw new Error(`Percolator deploy slots differ from pinned Round 4: ${JSON.stringify([e0.deploySlots, e1.deploySlots])}`);
  }
  if (e0.ammPaused !== e1.ammPaused) {
    throw new Error(`Endpoints disagree on AMM paused state: ${e0.ammPaused} vs ${e1.ammPaused}`);
  }
  if (e0.btc.closeOfShortAllowed !== e1.btc.closeOfShortAllowed) {
    throw new Error(`Endpoints disagree on BTC AMM close path: ${e0.btc.closeOfShortAllowed} vs ${e1.btc.closeOfShortAllowed}`);
  }
  if (e0.eth.closeOfShortAllowed !== e1.eth.closeOfShortAllowed) {
    throw new Error(`Endpoints disagree on ETH AMM close path: ${e0.eth.closeOfShortAllowed} vs ${e1.eth.closeOfShortAllowed}`);
  }
  if (e0.btc.status !== 0 || e1.btc.status !== 0 || e0.btc.deficitMode !== 0 || e1.btc.deficitMode !== 0) {
    throw new Error(`BTC market is not active/healthy: ${JSON.stringify([e0.btc, e1.btc])}`);
  }
  const m0 = e0._raw.btcMarket.markPrice;
  const m1 = e1._raw.btcMarket.markPrice;
  const diff = m0 > m1 ? m0 - m1 : m1 - m0;
  if (m0 === 0n || m1 === 0n || diff * 100n > m0) {
    throw new Error(`Endpoints disagree on BTC mark price by >1%: ${m0} vs ${m1}`);
  }

  return {
    ammCloseAllowed: e0.btc.closeOfShortAllowed,
    pinsMatch: true,
    endpoints: perEndpoint.map(({ _raw, ...rest }) => rest),
    btcMarket: e0._raw.btcMarket,
    ethMarket: e0._raw.ethMarket,
    lpPortfolio: e0._raw.lp,
  };
}

// Scan every Percolator portfolio account (dataSize 976) for off-curve owners,
// and cross-check every discovered account's owner@56 bytes on the secondary endpoint.
export async function scanPortfolioOwners(endpoints = ENDPOINTS) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const gpas = await rpcCall(endpoints[0], 'getProgramAccounts', [
        PERC.core.toBase58(),
        {
          encoding: 'base64',
          filters: [{ dataSize: CAPS.portfolioSpace }],
          dataSlice: { offset: 56, length: 32 },
          commitment: 'finalized',
        },
      ]);

      const discovered = gpas.map((item) => ({
        portfolio: item.pubkey,
        owner: new PublicKey(Buffer.from(item.account.data[0], 'base64')).toBase58(),
      }));

      // Verify secondary endpoint status: publicnode refuses gPA (HTTP 403), so verify every discovered
      // account's owner@56 bytes via chunked getMultipleAccounts on the secondary endpoint.
      const addresses = discovered.map((d) => d.portfolio);
      const secRes = await getMultipleAccountsChunked(endpoints[1], addresses, {
        commitment: 'finalized',
        dataSlice: { offset: 56, length: 32 },
        batchSize: 5,
      });
      let secondaryMatches = 0;
      for (let i = 0; i < discovered.length; i++) {
        const acc = secRes.accounts[i];
        if (!acc || acc.owner !== PERC.core.toBase58()) {
          throw new Error(`Secondary endpoint missing or wrong owner for portfolio ${discovered[i].portfolio}`);
        }
        const secOwner = new PublicKey(acc.data).toBase58();
        if (secOwner !== discovered[i].owner) {
          throw new Error(
            `Secondary endpoint owner mismatch for portfolio ${discovered[i].portfolio}: ${discovered[i].owner} vs ${secOwner}`,
          );
        }
        secondaryMatches++;
      }
      const secondaryGpaNote = `gPA on ${endpoints[0]}; all ${secondaryMatches} portfolios' owner@56 bytes verified via getMultipleAccounts on ${endpoints[1]} at slot ${secRes.slot}`;

      const summary = summarizeOwnerScan(discovered);
      const ownedByR1Vault = discovered
        .filter((d) => d.owner === RIG_DEFAULTS.r1Vault.toBase58())
        .map((d) => d.portfolio);
      const ownedByRig = discovered
        .filter((d) => d.owner === RIG_DEFAULTS.rig.toBase58())
        .map((d) => d.portfolio);

      return {
        ...summary,
        ownedByR1Vault,
        ownedByRig,
        verification: secondaryGpaNote,
        secondarySlot: secRes.slot,
      };
    } catch (err) {
      lastError = err;
      if (attempt < 3) await sleep(1500);
    }
  }
  throw lastError;
}

export async function readRigAndR1State({ commitment = 'finalized', minSlot = 0, endpoints = ENDPOINTS } = {}) {
  const addrs = [
    RIG_DEFAULTS.rig.toBase58(),
    RIG_DEFAULTS.rigUsdcAta.toBase58(),
    RIG_DEFAULTS.r1Multisig.toBase58(),
    RIG_DEFAULTS.r1Vault.toBase58(),
    RIG_DEFAULTS.r1UsdcAta.toBase58(),
  ];
  const { slots, accounts } = await readVerifiedAccounts(addrs, { commitment, minSlot, endpoints });
  const [rigAcc, rigAtaAcc, msAcc, vaultAcc, r1AtaAcc] = accounts;
  if (!rigAcc || !rigAtaAcc || !msAcc || !r1AtaAcc) {
    throw new Error('Missing expected rig or R1 account on chain');
  }
  if (msAcc.owner !== SQUADS_PROGRAM.toBase58()) throw new Error('R1 multisig owner mismatch');
  if (rigAtaAcc.owner !== TOKEN_PROGRAM.toBase58() || r1AtaAcc.owner !== TOKEN_PROGRAM.toBase58()) {
    throw new Error('USDC token account owner mismatch');
  }
  const rigToken = parseTokenAccount(rigAtaAcc.data);
  const r1Token = parseTokenAccount(r1AtaAcc.data);
  const ms = parseMultisig(msAcc.data);
  return {
    slots,
    rig: {
      lamports: rigAcc.lamports,
      usdc: rigToken.amount,
    },
    r1: {
      multisig: ms,
      vaultLamports: vaultAcc ? vaultAcc.lamports : 0n,
      vaultOwner: vaultAcc ? vaultAcc.owner : null,
      usdc: r1Token.amount,
    },
  };
}

export async function getPortfolioRent(endpoints = ENDPOINTS) {
  const [r0, r1] = await Promise.all([
    rpcCall(endpoints[0], 'getMinimumBalanceForRentExemption', [CAPS.portfolioSpace]),
    rpcCall(endpoints[1], 'getMinimumBalanceForRentExemption', [CAPS.portfolioSpace]),
  ]);
  if (r0 !== r1) throw new Error(`Endpoints disagree on 976-byte rent: ${r0} vs ${r1}`);
  return BigInt(r0);
}

export async function getLatestBlockhash(endpoint = ENDPOINTS[0]) {
  const res = await rpcCall(endpoint, 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  return {
    blockhash: res.value.blockhash,
    lastValidBlockHeight: Number(res.value.lastValidBlockHeight),
  };
}

export async function waitForSignatureFinalized(signature, lastValidBlockHeight, endpoints = ENDPOINTS) {
  const started = Date.now();
  while (Date.now() - started < 180_000) {
    for (const ep of endpoints) {
      try {
        const res = await rpcCall(ep, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }], {
          maxAttempts: 3,
        });
        const status = res?.value?.[0];
        if (status) {
          if (status.err) {
            return { finalized: true, err: status.err, slot: status.slot, confirmationStatus: status.confirmationStatus };
          }
          if (status.confirmationStatus === 'finalized') {
            return { finalized: true, err: null, slot: status.slot, confirmationStatus: 'finalized' };
          }
        }
      } catch {
        // try next endpoint
      }
    }
    const bh = await rpcCall(endpoints[0], 'getBlockHeight', [{ commitment: 'confirmed' }]);
    if (lastValidBlockHeight && Number(bh) > lastValidBlockHeight) {
      // One final check on both endpoints before declaring expired.
      for (const ep of endpoints) {
        const res = await rpcCall(ep, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
        const status = res?.value?.[0];
        if (status?.confirmationStatus === 'finalized' || status?.err) {
          return { finalized: true, err: status.err ?? null, slot: status.slot, confirmationStatus: status.confirmationStatus };
        }
      }
      return { finalized: false, expired: true, err: null, slot: null };
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for finalization of ${signature}`);
}

export async function fetchFinalizedTransaction(signature, endpoints = ENDPOINTS) {
  for (let attempt = 1; attempt <= 15; attempt++) {
    for (const ep of endpoints) {
      try {
        const tx = await rpcCall(
          ep,
          'getTransaction',
          [signature, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
          { maxAttempts: 3 },
        );
        if (tx && tx.meta) return tx;
      } catch {
        // retry
      }
    }
    await sleep(1500);
  }
  throw new Error(`Finalized transaction ${signature} not available from RPC`);
}

// Simulate immediately before sending, enforce spending caps, persist pending signature before send,
// re-broadcast idempotently until finalized, and verify finalized transaction deltas.
export async function simulateAndSendFinalized({
  name,
  programId,
  tx,
  lastValidBlockHeight,
  priorityFeeLamports,
  plannedOutflow,
  runningOutflow,
  rigAddress = RIG_DEFAULTS.rig.toBase58(),
  rigUsdcAta = RIG_DEFAULTS.rigUsdcAta.toBase58(),
  onBeforeSend,
  endpoints = ENDPOINTS,
}) {
  if (BigInt(priorityFeeLamports) > CAPS.priorityFeeLamports) {
    throw new Error(`${name}: priority fee ${priorityFeeLamports} exceeds cap ${CAPS.priorityFeeLamports}`);
  }
  checkSpendingCap(runningOutflow, plannedOutflow);

  const rawBytes = Buffer.from(tx.serialize());
  if (rawBytes.length > 1232) {
    throw new Error(`${name}: serialized transaction is ${rawBytes.length} bytes (> 1232 limit)`);
  }
  const b64 = rawBytes.toString('base64');
  const wireSha256 = sha256(rawBytes);

  // 1. Simulate IMMEDIATELY before sending.
  const sim = await rpcCall(endpoints[0], 'simulateTransaction', [
    b64,
    { encoding: 'base64', sigVerify: true, commitment: 'confirmed', replaceRecentBlockhash: false },
  ]);
  const simResult = {
    error: sim.value.err ?? null,
    unitsConsumed: sim.value.unitsConsumed ?? null,
    slot: sim.context?.slot ?? null,
    wireSha256,
    logsTail: (sim.value.logs ?? []).slice(-10),
  };
  if (sim.value.err) {
    const err = new Error(
      `${name}: pre-send simulation failed: ${JSON.stringify(sim.value.err)}\nLogs:\n${(sim.value.logs ?? []).join('\n')}`,
    );
    err.simulation = simResult;
    throw err;
  }

  // Extract signature from signed VersionedTransaction bytes (base58).
  const bs58Sig = encodeBase58(tx.signatures[0]);
  if (onBeforeSend) {
    onBeforeSend({
      name,
      signature: bs58Sig,
      programId,
      lastValidBlockHeight,
      wireSha256,
      txBytes: rawBytes.length,
      priorityFeeLamports: String(priorityFeeLamports),
      simulation: simResult,
    });
  }

  // 2. Send and re-broadcast idempotently until finalized or expired.
  let sentSignature = await rpcCall(endpoints[0], 'sendTransaction', [
    b64,
    { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0 },
  ]);
  if (sentSignature !== bs58Sig) {
    throw new Error(`${name}: RPC returned signature ${sentSignature} != expected ${bs58Sig}`);
  }

  // Also submit to secondary endpoint (best-effort) so leaders receive it quickly.
  rpcCall(
    endpoints[1],
    'sendTransaction',
    [b64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }],
    { maxAttempts: 1 },
  ).catch(() => {});

  const started = Date.now();
  let lastResend = started;
  let finalStatus = null;
  while (Date.now() - started < 180_000) {
    for (const ep of endpoints) {
      try {
        const res = await rpcCall(ep, 'getSignatureStatuses', [[bs58Sig], { searchTransactionHistory: true }], {
          maxAttempts: 2,
        });
        const status = res?.value?.[0];
        if (status?.err) {
          throw new Error(`${name}: transaction failed on chain: ${JSON.stringify(status.err)} (sig ${bs58Sig})`);
        }
        if (status?.confirmationStatus === 'finalized') {
          finalStatus = status;
          break;
        }
      } catch (e) {
        if (/failed on chain/.test(e.message)) throw e;
      }
    }
    if (finalStatus) break;

    const bh = Number(await rpcCall(endpoints[0], 'getBlockHeight', [{ commitment: 'confirmed' }]));
    if (bh > lastValidBlockHeight) {
      // Double check both endpoints before declaring expired.
      for (const ep of endpoints) {
        const res = await rpcCall(ep, 'getSignatureStatuses', [[bs58Sig], { searchTransactionHistory: true }]);
        const status = res?.value?.[0];
        if (status?.confirmationStatus === 'finalized') {
          finalStatus = status;
          break;
        }
        if (status?.err) {
          throw new Error(`${name}: transaction failed on chain: ${JSON.stringify(status.err)} (sig ${bs58Sig})`);
        }
      }
      if (finalStatus) break;
      const expErr = new Error(`${name}: transaction ${bs58Sig} expired past blockHeight ${lastValidBlockHeight}`);
      expErr.expired = true;
      throw expErr;
    }

    if (Date.now() - lastResend >= 3000) {
      lastResend = Date.now();
      for (const ep of endpoints) {
        rpcCall(
          ep,
          'sendTransaction',
          [b64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }],
          { maxAttempts: 1 },
        ).catch(() => {});
      }
    }
    await sleep(1800);
  }

  if (!finalStatus) {
    throw new Error(`${name}: timed out waiting for finalized status on ${bs58Sig}`);
  }

  // Wait for secondary endpoint to also confirm finalized (best-effort up to 15s) so downstream reads agree.
  for (let i = 0; i < 8; i++) {
    try {
      const res = await rpcCall(endpoints[1], 'getSignatureStatuses', [[bs58Sig], { searchTransactionHistory: true }], {
        maxAttempts: 2,
      });
      if (res?.value?.[0]?.confirmationStatus === 'finalized') break;
    } catch {
      // ignore
    }
    await sleep(1500);
  }

  const finalizedTx = await fetchFinalizedTransaction(bs58Sig, endpoints);
  if (finalizedTx.meta.err) {
    throw new Error(`${name}: finalized transaction has error: ${JSON.stringify(finalizedTx.meta.err)} (sig ${bs58Sig})`);
  }
  const delta = extractRigTxDelta(finalizedTx, rigAddress, rigUsdcAta);
  return {
    signature: bs58Sig,
    slot: finalizedTx.slot,
    txBytes: rawBytes.length,
    wireSha256,
    simulation: simResult,
    logs: finalizedTx.meta.logMessages ?? [],
    delta,
  };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function encodeBase58(bytes) {
  let num = 0n;
  for (const byte of bytes) num = (num << 8n) + BigInt(byte);
  let out = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    out = B58[rem] + out;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte === 0) out = '1' + out;
    else break;
  }
  return out || '1';
}

export { SYSTEM_PROGRAM };
