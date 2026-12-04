// Faults exist only in a child process's module loader; production files are never written.
export const mutations = [
  {
    id: 'discount-above-tolerance',
    target: 'packages/intel/src/market/checks.ts',
    before: 'const exceeds = under * 10_000n > BigInt(o.toleranceBps) * rv;',
    after: 'const exceeds = under * 100n > BigInt(o.toleranceBps) * rv;',
    test: 'discount above tolerance: the frozen minimum must stop',
    cause: 'Compare a percent-scaled shortfall with a basis-point tolerance, accepting an unsafe minimum.',
    instrument: 'checkSwapMinimum verdict, risk code, exact decimal thresholds and Finding schema',
  },
  {
    id: 'provider-spread',
    target: 'packages/market/src/composite/market.ts',
    before: 'bps = Math.max(bps, gapBpsRoundUp(fresh[0]!.value, other.value));',
    after: 'bps = 0;',
    test: 'provider spread: two prices two percent apart require review',
    cause: 'Suppress the measured gap between fresh providers, losing the intelligence Review.',
    instrument: 'createCompositeMarket output and checkProviderSpread verdict, source provenance and Finding schema',
  },
  {
    id: 'stale-time',
    target: 'packages/market/src/composite/market.ts',
    before: 'const since = reading.sourceAt ?? reading.observedAt;',
    after: 'const since = reading.observedAt;',
    test: 'stale time: an old source timestamp cannot become fresh on receipt',
    cause: 'Use receipt time instead of the older source timestamp, treating an expired payload as fresh.',
    instrument: 'fixed-clock source age and cached age boundaries, composite stale bits and downstream Finding',
  },
];
