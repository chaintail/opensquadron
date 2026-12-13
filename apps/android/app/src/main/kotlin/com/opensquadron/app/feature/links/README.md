# Deep links, HTTPS App Links, and Telegram linking (`com.opensquadron.app.feature.links`)

Android uses the approved web host from `BuildConfig.WEB_HOST` for every public link. The
proposal detail screen, clipboard, Sharesheet and offline QR all use the same URL,
`https://<webHost>/s/<multisig>/proposals/<index>`. The squadron address is public. A shared link
carries no signer, provider, signature, wallet permission or action. A recipient opens a fresh
two-provider review on Solana mainnet. Saving a squadron and choosing an action are separate steps.

## What lives here

- `AppLinks.kt`: strict parser and router for `opensquadron://s/<multisig>`,
  `opensquadron://s/<multisig>/p/<index>`, and `https://<webHost>/s/...` links. Validates 32-byte
  Base58 Solana addresses and positive canonical unsigned 64-bit proposal numbers. It rejects
  userinfo, custom ports, queries, fragments, encoded path separators, unknown hosts and Recents replays (`FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`).
  Resolves routes dynamically against registered `ShellRegistry.features` through `Feature.links`.
- `PendingLinkStore.kt` keeps the last validated destination while locked, expires stale links
  and consumes each destination once. Member alert taps still pass through member verification.
- `LinkResolver.kt`: loads the targeted squadron or proposal through `com.opensquadron.app.data.api`
  (`DataRepositories`), preserving `EndpointMismatch` Stops intact. Read projections never
  authorize signing; S10 must still read and compare both RPC endpoints on device.
- `TelegramLink.kt`: chat-target validation matching `POST /v1/devices`, trusted `t.me` /
  `telegram.me` bot intent builder, HTTP client for the S26 Telegram one-time link flow, and a
  coroutine state machine ready to bind when screens are added.
