import { isDeepStrictEqual } from 'node:util';

export function createRpc(endpoint, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('RPC must use HTTP or HTTPS');
  let id = 0;
  return async (method, params) => {
    if (!['getSignatureStatuses', 'getTransaction'].includes(method)) throw new Error('verification is read-only');
    const requestId = ++id;
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    const body = await response.json();
    if (body.jsonrpc !== '2.0' || body.id !== requestId || body.error || !Object.hasOwn(body, 'result')) {
      throw new Error(`${method}: invalid or failed JSON-RPC response`);
    }
    return body.result;
  };
}

export function checkTransaction(entry, status, tx) {
  if (!status || status.confirmationStatus !== 'finalized') throw new Error('signature is absent or not finalized');
  if (!tx || !tx.meta || !tx.transaction?.message) throw new Error('finalized transaction is unavailable');
  if (!Number.isSafeInteger(status.slot) || status.slot < 0 || tx.slot !== status.slot) throw new Error('transaction/status slot mismatch');
  if (tx.transaction.signatures?.[0] !== entry.signature) throw new Error('transaction signature mismatch');
  if (!isDeepStrictEqual(status.err, entry.expectedError) || !isDeepStrictEqual(tx.meta.err, entry.expectedError)) {
    throw new Error(`unexpected error state: expected ${JSON.stringify(entry.expectedError)}, status ${JSON.stringify(status.err)}, transaction ${JSON.stringify(tx.meta.err)}`);
  }
  const message = tx.transaction.message;
  if (!Array.isArray(message.accountKeys) || !Array.isArray(message.instructions)) throw new Error('malformed transaction message');
  const parsed = message.accountKeys.every(key => key && typeof key === 'object' && typeof key.signer === 'boolean');
  const keys = message.accountKeys.map(key => typeof key === 'string' ? key : key.pubkey);
  const signers = parsed ? message.accountKeys.filter(key => key.signer).map(key => key.pubkey) :
    keys.slice(0, Number.isInteger(message.header?.numRequiredSignatures) ? message.header.numRequiredSignatures : 0);
  if (!signers.includes(entry.signer)) throw new Error('expected signer did not sign');
  // JSON encoding lists ALT-loaded keys separately; jsonParsed normally includes
  // them in accountKeys. Both top-level and CPI instruction indices use this order.
  if (!parsed) keys.push(...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? []));
  const inner = tx.meta.innerInstructions ?? [];
  if (!Array.isArray(inner)) throw new Error('malformed inner instructions');
  const instructions = [...message.instructions, ...inner.flatMap(group => {
    if (!Array.isArray(group.instructions)) throw new Error('malformed inner instruction group');
    return group.instructions;
  })];
  const programs = instructions.map(ix => ix.programId ?? keys[ix.programIdIndex]);
  if (!programs.includes(entry.programId)) throw new Error('expected program was not invoked');
  if (entry.expectedErrorName) {
    const logs = tx.meta.logMessages;
    // Bind the Anchor error name to the expected program's active invocation.
    // Merely mentioning Unauthorized in a memo is not a refusal receipt.
    const stack = [];
    let found = false;
    for (const line of logs ?? []) {
      const invoke = /^Program (\S+) invoke \[\d+\]$/.exec(line);
      if (invoke) stack.push(invoke[1]);
      if (stack.at(-1) === entry.programId && line.includes(`Error Code: ${entry.expectedErrorName}.`)) found = true;
      if (/^Program \S+ (?:success|failed:)/.test(line)) stack.pop();
    }
    if (!found) throw new Error(`expected program error name absent: ${entry.expectedErrorName}`);
  }
  return { slot: tx.slot, error: tx.meta.err, programId: entry.programId, signer: entry.signer };
}

export async function verifyLive(entries, rpc) {
  if (!entries.length) throw new Error('no annotated transaction signatures under proof/');
  const results = [];
  // Cache RPC data by signature, but check every record's own assertions.
  const cache = new Map();
  for (const entry of entries) {
    try {
      if (!cache.has(entry.signature)) {
        const statuses = await rpc('getSignatureStatuses', [[entry.signature], { searchTransactionHistory: true }]);
        if (!Array.isArray(statuses?.value) || statuses.value.length !== 1) throw new Error('invalid signature status response');
        const status = statuses.value[0];
        if (!status || status.confirmationStatus !== 'finalized') throw new Error('signature is absent or not finalized');
        const tx = await rpc('getTransaction', [entry.signature, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
        cache.set(entry.signature, { status, tx });
      }
      const { status, tx } = cache.get(entry.signature);
      results.push({ location: entry.location, signature: entry.signature, status: 'PASS', ...checkTransaction(entry, status, tx) });
    } catch (error) {
      results.push({ location: entry.location, signature: entry.signature, status: 'FAIL', error: error.message });
    }
  }
  return results;
}
