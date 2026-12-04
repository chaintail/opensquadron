# Deep links, HTTPS App Links, and Telegram linking (`com.opensquadron.app.feature.links`)

Non-UI link parsing, routing, persistence, repository resolution, and Telegram link client logic
for Android. No Compose screen (`Feature.kt`) is registered yet while phone screens remain held for
owner review.

## What lives here

- `AppLinks.kt`: strict parser and router for `opensquadron://s/<multisig>`,
  `opensquadron://s/<multisig>/p/<index>`, and `https://<webHost>/s/...` links. Validates 32-byte
  Base58 Solana addresses and unsigned 64-bit proposal indices, rejects userinfo, custom ports,
  encoded path separators, unknown hosts, and Recents replays (`FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`).
  Resolves routes dynamically against registered `ShellRegistry.features` through `Feature.links`.
- `PendingLinkStore.kt`: latest-wins persistence for tapped links and notifications while the app
  is locked behind `AppLock`, with TTL expiration and single consumption.
- `LinkResolver.kt`: loads the targeted squadron or proposal through `com.opensquadron.app.data.api`
  (`DataRepositories`), preserving `EndpointMismatch` Stops intact. Read projections never
  authorize signing; S10 must still read and compare both RPC endpoints on device.
- `TelegramLink.kt`: chat-target validation matching `POST /v1/devices`, trusted `t.me` /
  `telegram.me` bot intent builder, HTTP client for the S26 Telegram one-time link flow, and a
  coroutine state machine ready to bind when screens are added.
