/** Optional per-request consent, held in memory only. Network verification may outlive
 * the page, connection, selected vault or reviewed terms that authorized the request. */
const guards = new WeakMap<object, () => boolean>();

export function bindTransactionGuard<T extends { serialize(): Uint8Array }>(tx: T, current: () => boolean): T {
  const original = guards.get(tx);
  const expected = Uint8Array.from(tx.serialize());
  guards.set(tx, () => {
    if ((original && !original()) || current() !== true) return false;
    const actual = tx.serialize();
    return actual.length === expected.length && expected.every((x, i) => actual[i] === x);
  });
  return tx;
}

export function checkTransactionGuard(tx: object): void {
  const bound = guards.get(tx);
  if (bound && !bound()) throw new Error("The request changed or ended. Review it again before signing.");
}

/** Close over the exact object and check synchronously after the network gate, immediately
 * before invoking the wallet. No asynchronous work may separate these two operations. */
export function walletHandoff<T extends object, R>(tx: T, sign: (tx: T) => Promise<R>) {
  return () => {
    checkTransactionGuard(tx);
    return sign(tx);
  };
}

export function walletBatchHandoff<T extends object, R>(txs: T[], sign: (txs: T[]) => Promise<R>) {
  const original = txs.slice();
  return () => {
    if (txs.length !== original.length || original.some((tx, i) => tx !== txs[i])) {
      throw new Error("The wallet requests changed. Review the transactions again.");
    }
    original.forEach(checkTransactionGuard);
    return sign(original);
  };
}
