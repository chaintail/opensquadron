/** Bound concurrent reads even when many additional indices are tracked. Preserve snapshot order.
 * A failed page stops subsequent pages. Never total a partial set of vaults.
 */
export async function readVaults<T, R>(vaults: readonly T[], read: (vault: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < vaults.length; start += 4) {
    signal?.throwIfAborted();
    results.push(...await Promise.all(vaults.slice(start, start + 4).map(read)));
  }
  signal?.throwIfAborted();
  return results;
}
