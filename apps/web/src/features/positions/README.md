# Positions

The route `/s/:multisig/positions` groups vault positions by venue and orders them by gross notional. The page shows four metrics above a desktop table or phone cards. A member can inspect the vault, market, collateral, current size, fees, close limit and settlement before proposing a close.

## Reading the positions

- Pending opens stay outside equity, PnL and leverage until they fill. A matching executed close keeps the position visible until settlement. A pending proposal links to its existing review. The match uses venue, market, side and account.
- Phoenix markets can share a trader. The account contributes equity once. Each market contributes its own notional and PnL.
- Margin equity includes unrealised PnL less signed accrued fees. Estimated closing fees are shown separately. When fee details are incomplete the venue’s shared net figure can stand in if it is consistent. A missing price or conflicting account figures leave equity and leverage unavailable.
- The Jupiter and Phoenix readers express health as equity divided by maintenance. Coverage of 100% meets the maintenance requirement. A cushion of 20% starts the review range and 50% starts the healthy range. The bar spans 0–200% and the label carries the actual coverage.
- Carry uses the side-specific rate when available. Otherwise the signed market rate is for a short. Stale readings, future timestamps and Phoenix chain-only fallback rates are unavailable. An em dash indicates a missing value.
- Watch mode keeps the account and explorer links. Closing is available for settled, vault-owned Jupiter Perps and Phoenix positions when the venue permits it.

## Creating a proposal

`livePort.ts` and `verifiedClose.ts` verify the current vault and proposal index, read the position and market from the configured endpoint pair, and build one venue instruction. The review uses those direct results. The proposal must decode to one `perp.close` at the displayed limit. Jupiter requests a full close through a keeper. Phoenix uses a reduce-only order for the reviewed lot size.

The hold authorizes proposal creation only. The device verifies the member's permission, current position, account receipts, payload, transaction index and blockhash before the wallet and after its response. It verifies the Ed25519 signature and original message locally. It saves a public receipt before broadcast. The RPC pair and network checks come from one connection. After interruption, check both providers before polling the original signature with no signed wire. Verify the network again before accepting any terminal result or removing an exact matching receipt. A provider switch or an unreadable response leaves the receipt available. Approval and execution have separate reviews at `/s/:multisig/proposals/:index`.

## Linked close drafts

An untrusted order link must match one current position on vault 0 by market, side and exact USD notional. Any supplied venue and collateral amount must also match. An ambiguous, expired, stale or partial match leaves the draft blocked. Discarding the link restores the normal position controls.

Review displays the requested amounts and slippage in basis points. The default and maximum are 100 bps. A stricter limit travels through the original close and every rebuild. The checked position must match again before the wallet and after it answers. The live fragment, route and expiry guard both steps. The draft cannot initiate a signature or furnish executable instructions.

## Offline verification

```sh
node --test --test-concurrency=1 apps/web/src/features/positions/*.test.ts
node apps/web/src/features/positions/check/positions.check.ts
npx playwright test -c apps/web/src/features/positions/check/playwright.config.ts
```

The standalone browser check accepts `CHROME_PATH` and an optional capture directory argument. It checks metric placement, 44 px control targets, a 120 px desktop health column, phone reflow and each display state. The Playwright suite also exercises the release close port against a local bank with throwaway keys, recorded market accounts, hosted and direct settings, keyboard controls, forced colors and narrow screens. `fixturePort.ts` is development-only. Its default source cannot sign. Only the isolated browser harness installs a bank on that source.

These checks do not exercise public endpoints, production wallet software, real proposal execution, keeper fills or refunds.
