# MKT-02 handoff

Primary deliverable: CoinMarketCap read adapter, owned entirely by MKT-02. It returns the frozen MarketData interface through the existing area export. Endpoint permissions come from parsed G-M1 results; successful responses are retained by request identity, with explicit stale Reading metadata after failures.

Secondary deliverable: offline protocol replay tests, keyed smoke driver and integration documentation. No network port, VM slot, funded key or external API quota was used. No live process remains. No lease or active pointer was acquired.

Dependencies: G-M1 has not supplied proof/gates/m1.json or event-key captures. Its owner must produce the result schema documented in README.md, with measured status and expiry. That result and authorized key quota are the scarce resource for live verification. Next executable step after those arrive: set CMC_GATE_FILE, CMC_API_KEY and CMC_LONG_TAIL_MINT, then run the documented smoke command. No live entitlement is claimed by the offline tests.

Change requests:

- Contracts owner: GlobalMetrics, TokenInfo and PoolLiquidity need Reading metadata, including stale state and endpoint dependencies. The frozen contracts were left intact; onReading currently carries that state for integrators.
- G-M1 owner: align the result file with the documented gate/path/status schema and replace protocol replay evidence with actual key captures when available.
- MKT-01 / guard owner: the unchanged baseline fails text-gate in coingecko/README.md, coingecko/index.ts and coingecko/smoke.ts. The same three findings occur with --head HEAD before the MKT-02 commit. MKT-02 cannot edit those paths.

Validation and input hashes are pinned in verification.json. Tests establish adapter behavior and type compatibility, not live endpoint entitlement, executable liquidity, signing-path checks or a device pass. Follow the task brief's no-push instruction; the completed commit remains local on task/MKT-02.
